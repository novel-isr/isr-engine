import { encodeCachedResponse } from '../server/compressedReplay';
import { compileCspNonceTemplate, instantiateCspNonceTemplate } from '../security/cspNonceTemplate';
import type { CacheRenderLease } from '../cache/ResponseCacheBackend';
/**
 * ISR 缓存中间件插件 —— engine 的差异化核心能力
 *
 * 架构位置：
 *   Express → [security/compression/body] → ops routes → **ISR Cache** → Vite → @vitejs/plugin-rsc handler
 *
 * 工作流（含 SWR / stale-while-revalidate）：
 *   1. 拦截可缓存的 GET 请求（HTML / RSC Flight 流），构造 cache key
 *   2. HIT：`now < expiresAt` → 直接回放（`X-Cache-Status: HIT`）
 *   3. STALE：`expiresAt ≤ now < hardExpiresAt` → 回放旧内容（`X-Cache-Status: STALE`）
 *      并在后台发起一次内部 HTTP 请求（带 `X-ISR-Background-Revalidate: 1` 头）
 *      触发重新渲染 + 入缓存，不阻塞当前响应
 *   4. MISS：无条目 / 超过 hardExpiresAt → 放行到 Vite + plugin-rsc 渲染，
 *      monkey-patch res.write/res.end 捕获字节后入缓存
 *
 * 失效链路：
 *   Server Action 调用 revalidatePath('/x') → rsc/revalidate 分发 →
 *   本插件在 registerInvalidator 注册的 callback 清理 `GET:/x` 与 `GET:/x_.rsc` 条目
 *
 * 缓存策略：
 *   - 只缓存 GET 请求 + 200 状态 + Content-Type 为 text/html 或 text/x-component 的响应
 *   - 路由级配置：
 *       '/'        : 'isr'                                    -- shorthand，用默认 TTL
 *       '/books'   : { mode: 'isr', ttl: 60, staleWhileRevalidate: 300 }
 *       '/about'   : 'ssg'
 *       '/login'   : 'ssr'                                    -- 不缓存
 *   - 默认 TTL：ssr.config.ts 的顶层 `revalidate`（默认 3600 秒）
 *   - Vite 内部路径 (/@*, /__vite*, /node_modules/.vite/*) 和静态资源一律旁路
 *
 * 可观测性：
 *   响应头 `X-Cache-Status: HIT | STALE | MISS | BYPASS | REVALIDATING`
 *   响应头 `X-Cache-Key` 便于排错
 *   响应头 `X-Cache-Age`（HIT/STALE 时命中的年龄，秒）
 */

import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { isUint8Array } from 'node:util/types';
import { selectRouteRule } from '../engine/RenderMode';
import { assertCacheDuration, resolveCacheDurations } from '../utils/cacheDuration';
import { LRUCache } from 'lru-cache';
import { createMemoryCacheStore, type IsrCacheStore, type IsrCachedEntry } from './isrCacheStore';
import {
  sendPrometheusMetrics,
  recordHttpRequest,
  cacheEntriesGauge,
  cacheRevalidatingGauge,
  l2ReadTimeoutsTotal,
} from '../metrics/PromMetrics';
import type { Plugin, Connect } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { ISRConfig, RenderModeType, RouteRule } from '../types';
import { Logger } from '../logger/Logger';
import {
  contentResponseTargets,
  registerInvalidator,
  type RevalidateTarget,
} from '@/rsc/revalidate';
import {
  invalidateContentCaches,
  type ContentPublication,
} from '@/defaults/runtime/contentRevalidation';
import {
  contentPathname,
  normalizePath,
  RSC_URL_POSTFIX,
  stripQuery,
  stripRscSuffix,
} from '@/utils/isrPath';
import { collectTags, runWithTagStore, isUncacheable } from '@/rsc/cacheTag';
import { loadConfig } from '../config/loadConfig';
import {
  bindRuntimeOpsConfig,
  createOpsAuthMiddleware,
  getOpsRequestLimiter,
  resolveOpsConfig,
} from '@/server/opsConfig';
import { stripRscClientReferenceCacheSuffix } from './devAssetRequestMiddleware';
import { createAutoCacheStore } from '@/cache/createAutoCacheStore';
import { RedisInvalidationBus } from '@/cache/RedisInvalidationBus';
import { hasRuntimeRedisConnection, resolveRuntimeRedisConfig } from '@/config/resolveRuntimeRedis';
import { getCookieHeader, readCookie, parseCookieHeader } from '@/utils/cookie';
import { ANON_COOKIE_NAME } from '@/context/createServerRequestContext';
import { getRequestContext } from '@/context/RequestContext';
import { fnv1a32Base36 } from '@/utils/hash';
import { parseLocale, type I18nConfig } from '@/runtime/i18n';
import {
  isSupportedLocalePreference,
  LOCALE_PREFERENCE_COOKIE_NAME,
} from '@/runtime/localePreference';

const logger = Logger.getInstance();

/** 单条缓存条目 —— 与 IsrCacheStore 对齐 */
type CachedEntry = IsrCachedEntry;

/** STALE 响应头的原因枚举 —— 让 SRE 区分 “正常 SWR” vs “bg 失败” vs “bg 进行中” */
export type StaleReason = 'swr-fresh' | 'swr-bg-pending' | 'swr-bg-failed-recent';

/** bg revalidate 失败时间戳的 LRU 上限 —— 防止失败大量唯一 key 导致内存泄漏 */
const BG_FAILURE_TRACK_MAX = 1000;
/** invalidation 时间戳的 LRU 上限 —— inventory 端点暴露 “target → lastInvalidatedMs” */
const INVALIDATION_LOG_MAX = 1000;
/** prefetch 冷却时间戳的 LRU 上限 —— 防止动态路径唯一值暴增导致内存泄漏 */
const PREFETCH_COOLDOWN_TRACK_MAX = 1000;
/** “最近失败” 窗口（毫秒）—— 在窗口内的 STALE 标记为 swr-bg-failed-recent */
const BG_FAILURE_RECENT_WINDOW_MS = 60_000;
/** Dev-only RSC transport identity. Generation-bound responses are single-use representations. */
const DEV_STYLE_GENERATION_HEADER = 'x-isr-engine-dev-style-generation';

/** 路由匹配解析结果（对应一个请求的缓存策略） */
interface ResolvedRouteRule {
  mode: RenderModeType;
  ttlSeconds: number;
  swrSeconds: number;
}

/** 路由规则的统一视图（兼容原始 ssr.config 与归一化后的 engine 配置） */
interface RoutingRules {
  globalMode: RenderModeType;
  routes: Record<string, RouteRule>;
  defaultTtlSeconds: number;
}

/** 插件选项 */
export interface IsrCacheMiddlewareOptions {
  /** @internal Enables development-only transport semantics for the Vite middleware. */
  development?: boolean;
  /** Production artifact identity; defaults to explicit APP_VERSION or dev for custom/dev hosts. */
  buildId?: string;
  /** Resolve a normalized page invalidation path to its deployment's canonical identity. */
  resolveInvalidationPath?: (pathname: string) => string;
  /** Manifest-bound immutable build timestamps; absent means runtime origin rendering. */
  staticSeedInfo?: (pathname: string) => { generatedAt: number } | undefined;
  /** Immutable build seed, consulted once per canonical SSG cache key; never a fallback. */
  staticSeed?: (pathname: string, policy: string) => Promise<CachedEntry | undefined>;
  /**
   * Admission for the single-flight leader before a new seed read. Returning false must
   * finish the denied response; neither denial nor an admission error can fall through to SSR.
   */
  staticSeedAdmission?: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
  /** 缓存最大条目数，默认 1000 */
  max?: number;
  /** 默认 TTL（秒），若未显式配置 revalidate 时兜底 */
  defaultTtlSeconds?: number;
  /**
   * 自定义 cache store —— 默认 createMemoryCacheStore({ max })
   * 想用 Redis/Hybrid：优先在 ssr.config.ts 配 runtime.redis；更底层的自定义 store
   * 仍可通过这里传入。engine 不强依赖 ioredis，符合 optionalDependencies 设计。
   */
  store?: IsrCacheStore;
  /**
   * Optional cross-process invalidation bus. Local revalidateTag/Path first
   * clears this process, then publishes the same target for sibling pods.
   */
  invalidationBus?: IsrInvalidationBus;
  /**
   * L2（如 Redis）异步读超时，毫秒。默认 100ms。
   * 超时按 miss 处理，防止 Redis 抖动拖慢 HIT/STALE 路径。
   */
  l2ReadTimeoutMs?: number;
  /**
   * 后台重验证请求的生命周期上限，毫秒。默认 30_000。
   * 防止 bg 请求卡住时 `revalidating` Set 永不清理导致后续 STALE 不再触发重渲。
   */
  backgroundRevalidateTimeoutMs?: number;
  /**
   * A/B variant 隔离。
   * 默认值：配置 runtime.experiments 时自动启用；否则关闭。
   * 启用后：cacheKey 追加 `|v=<fnv1a(cookie)>` 摘要，同一路径的不同 variant 用户各自独立缓存。
   * 适用：variant 影响 HTML 结构且数量 ≤ 4；不适用：按 user 细粒度分桶。
   */
  variantIsolation?: boolean;
  /**
   * variant 隔离时读取的 cookie 名称，默认 'ab'（与 ABVariantMiddleware 的默认值对齐）。
   */
  variantCookieName?: string;
  /**
   * Host 隔离。
   * 默认值：`config.runtime.hostIsolation`；都未配置时关闭。
   * 启用后：cacheKey 追加 `|h=<host>`，多域名打到同一进程时各 host 独立缓存。
   * 适用：按域名出不同内容（白标站 / tenant-by-domain）；单一站点不要开（缓存碎片化）。
   */
  hostIsolation?: boolean;
  /**
   * Cache key 应用层 namespace —— bump 它即整体失效（无需 SCAN/FLUSH），TTL 自然回收旧 entry。
   * 默认 `process.env.ISR_CACHE_NAMESPACE ?? 'default'`。
   *
   * 使用场景：
   *   - 业务上线了不兼容 schema 的渲染产物（比如某 component 改了输出结构）
   *   - 想强制全站冷启动而不影响其他共享 Redis 的服务
   * 实现：所有 cache key 形如 `<ENGINE_VERSION>:<namespace>:<原始 key>`
   *      旧前缀的 keys 仍在 Redis 但不再被读到，按 TTL 自然过期
   */
  cacheNamespace?: string;
  /**
   * HIT 时的相关路径预热。命中响应正常发回 client 后，**异步、非阻塞**地对相关路径
   * 发起内部 HTTP 预热请求，让下一跳直接 HIT。
   *
   * 配置示例：
   *   prefetchOnHit: ({ path }) => {
   *     if (/^\/book\/[^/]+$/.test(path)) {
   *       const id = path.split('/')[2];
   *       return [`/book/${id}/reviews`, `/book/${id}/related`];
   *     }
   *     return [];
   *   }
   *
   * 防自激：同一个目标路径在 `prefetchCooldownMs` 窗口内只触发一次（默认 30s）。
   * 防递归：预热请求带 sentinel header `X-ISR-Prefetch: 1`，命中 HIT 时不再触发二级预热。
   */
  prefetchOnHit?: (ctx: { path: string; cacheKey: string }) => string[] | Promise<string[]>;
  /**
   * 同目标 path 的预热冷却窗口（毫秒）。默认 30_000。
   */
  prefetchCooldownMs?: number;
  /**
   * 单条响应入缓存的字节上限。默认 5 * 1024 * 1024（5 MB）。
   *
   * 渲染阶段每个 chunk 写入 res 的同时会被累积进 `chunks: Buffer[]`，
   * 超过此阈值时**立刻丢弃捕获缓冲并跳过本次入缓存**（已发出的字节不影响 client）。
   *
   * 防御场景：
   *   - 列表页未分页导致渲染产物巨大
   *   - 上游 API 一次性返回大对象，模板逐字塞入 HTML
   *   - 并发 MISS 时 N × 大响应同时驻留堆中导致 OOM
   *
   * 设 0 关闭（不推荐）。
   */
  maxCachedBodyBytes?: number;
  /**
   * 本地 MISS 等待上限（默认 5 秒）。超时则允许单独渲染。
   * 使用可续租的共享缓存时，此值仅限制单次租期，等待上限由 coordinatedWaitMs 控制。
   * 设 0 关闭（不推荐——失去 thundering herd 保护，缓存击穿瞬间会把上游打挂）。
   */
  singleflightWaitMs?: number;
  /** 可续租的共享缓存单独限制等待总时长（默认 30 秒）。超时且仍有持有者时返回 503，避免并发回源。 */
  coordinatedWaitMs?: number;
}

/**
 * Engine 内部 cache key 格式版本。仅 engine 自身在 isrCachedEntry 序列化结构变化时 bump。
 * 用户层 namespace 用 cacheNamespace / ISR_CACHE_NAMESPACE 控制（独立维度）。
 */
const ENGINE_CACHE_KEY_VERSION = 'e3';

export type IsrInvalidationTarget =
  | (RevalidateTarget & { protocol?: 'response-v1' })
  | {
      kind: 'content';
      value: ContentPublication['id'];
      scopes: ContentPublication['scopes'];
      protocol?: 'response-v1';
    };

export interface IsrInvalidationBus {
  publish(target: IsrInvalidationTarget): Promise<void> | void;
  subscribe(listener: (target: IsrInvalidationTarget) => Promise<void> | void): () => void;
  destroy?(): Promise<void> | void;
}

/** 后台重验证请求的 sentinel 头，避免循环 */
const BG_REVALIDATE_HEADER = 'x-isr-background-revalidate';

/** 预热请求的 sentinel 头，避免 HIT → prefetch → HIT → prefetch 二次自激 */
const PREFETCH_HEADER = 'x-isr-prefetch';

/** 从 ISRConfig 提取路由规则 */
function extractRoutingRules(
  config: Partial<ISRConfig> | undefined,
  fallbackTtl: number
): RoutingRules {
  const cfg = (config ?? {}) as Record<string, unknown>;
  const globalMode = (cfg.renderMode as RenderModeType | undefined) || 'isr';
  const routes = (cfg.routes as Record<string, RouteRule> | undefined) || {};

  const revalidate = cfg.revalidate;
  assertCacheDuration(fallbackTtl, 'defaultTtlSeconds');
  const defaultTtlSeconds = revalidate === undefined ? fallbackTtl : revalidate;
  assertCacheDuration(defaultTtlSeconds, 'revalidate');
  resolveCacheDurations(defaultTtlSeconds);
  for (const [pattern, rule] of Object.entries(routes)) {
    if (typeof rule !== 'string')
      resolveCacheDurations(defaultTtlSeconds, rule, `routes.${pattern}`);
  }

  return { globalMode, routes, defaultTtlSeconds };
}

/**
 * 解析单条路由规则为 mode + TTL + SWR 窗口
 * shorthand 使用默认 TTL，SWR 窗口默认等于 TTL（即有效使用时间 = 2x TTL）
 */
function parseRouteRule(value: RouteRule, defaultTtl: number): ResolvedRouteRule {
  if (typeof value === 'string') {
    return { mode: value, ...resolveCacheDurations(defaultTtl) };
  }
  return { mode: value.mode, ...resolveCacheDurations(defaultTtl, value) };
}

/**
 * 按路径匹配路由规则 —— 与公开渲染模式共用匹配与优先级 > 全局默认
 */
function matchRouteRule(path: string, rules: RoutingRules): ResolvedRouteRule {
  const { routes, defaultTtlSeconds, globalMode } = rules;

  return parseRouteRule(selectRouteRule(path, routes) ?? globalMode, defaultTtlSeconds);
}

function hasRedisRuntime(config: Partial<ISRConfig> | undefined): boolean {
  return hasRuntimeRedisConnection(config?.runtime?.redis);
}

function withRuntimeCacheOptions(
  config: Partial<ISRConfig> | undefined,
  options: IsrCacheMiddlewareOptions
): IsrCacheMiddlewareOptions {
  extractRoutingRules(
    config,
    options.defaultTtlSeconds === undefined ? 3600 : options.defaultTtlSeconds
  );
  if (options.store) return options;

  const redis = resolveRuntimeRedisConfig(config?.runtime?.redis);
  const hasRedis = hasRedisRuntime(config);
  return {
    ...options,
    store: createAutoCacheStore({
      max: options.max,
      responseNamespace: `${options.development ? 'development' : 'production'}:${options.cacheNamespace ?? process.env.ISR_CACHE_NAMESPACE ?? 'default'}`,
      redisUrl: redis?.url,
      redisHost: redis?.host,
      redisPort: redis?.port,
      redisPassword: redis?.password,
      redisKeyPrefix: redis?.keyPrefix,
    }),
    invalidationBus:
      options.invalidationBus ??
      (hasRedis
        ? new RedisInvalidationBus({
            url: redis?.url,
            host: redis?.host,
            port: redis?.port,
            password: redis?.password,
            keyPrefix: redis?.keyPrefix,
            channel: redis?.invalidationChannel,
          })
        : undefined),
  };
}

/**
 * 框架无关的 ISR 缓存 handler —— connect-style 中间件
 *
 * `getCacheInspection()` / `getL2Inspection()` 给 inventory admin 端点用：
 * 让外部可以在 *不接触内部状态* 的前提下拉一份只读快照。
 * 拆两个方法是因为 L1 + invalidations 是同步快照（内存 Map），L2 是异步 SCAN（网络往返）。
 */
export interface IsrCacheHandler {
  (req: IncomingMessage, res: ServerResponse, next: Connect.NextFunction): void;
  clear(): void;
  destroy(): Promise<void>;
  getCacheInspection(): IsrCacheInspectionSnapshot;
  /**
   * 拉 L2（Redis）当前 SCAN 到的 key 元数据。memory 模式返回空数组。
   * 用 onlyInL2 字段标注 “这条 key 在 Redis 但不在本 pod 的 L1 LRU”，
   * 让 SRE 区分 “本 pod 的热数据” vs “其他 pod 写的 / 已被本 pod LRU 淘汰”。
   */
  getL2Inspection(limit: number): Promise<IsrCacheInspectionL2Entry[]>;
}

/** Inventory 端点用的只读快照（不暴露 body，只暴露元数据）*/
export interface IsrCacheInspectionEntry {
  /** 完整 cache key（含 namespace/version 前缀） */
  key: string;
  /** 入缓存毫秒时间戳 */
  storedAt: number;
  /** 进入 SWR 窗口的毫秒时间戳（旧 TTL 终点） */
  expiresAt: number;
  /** 硬过期毫秒时间戳（SWR 终点） */
  hardExpiresAt: number;
  /** 当前 entry 与 storedAt 的差（秒） */
  ageSeconds: number;
  /** fresh: now < expiresAt；stale: expiresAt ≤ now < hardExpiresAt；expired: now ≥ hardExpiresAt */
  status: 'fresh' | 'stale' | 'expired';
  /** body 字节数（不返回 body 本身） */
  sizeBytes: number;
  /** 业务声明的 tag 列表 */
  tags: string[];
}

export interface IsrCacheInspectionInvalidation {
  /** 形如 'path:/books/:id' / 'tag:books' */
  target: string;
  /** 最近一次失效的毫秒时间戳 */
  lastInvalidatedMs: number;
  /** 距今秒数 */
  ageSeconds: number;
}

/**
 * L2（Redis）entry 视图。Hybrid 模式下 inventory 把 L2 SCAN 出来的 key 也合并进来,
 * 让 SRE 在 prod 不需要 redis-cli 也能看全集群缓存内容。
 *
 * Redis 不存 storedAt 等业务时间戳，只暴露从 Redis 直接拿到的客观信息：sizeBytes + TTL。
 * onlyInL2=true 表示这条 key 在 Redis 但不在本 pod 的 L1 LRU（其他 pod 写的，或本 pod LRU 已淘汰）。
 */
export interface IsrCacheInspectionL2Entry {
  key: string;
  sizeBytes: number;
  ttlSecondsRemaining: number | undefined;
  onlyInL2: boolean;
}

export interface IsrCacheInspectionSnapshot {
  /** 拍快照时的时间戳，inventory 端点用它统一计算 ageSeconds */
  now: number;
  /** L1 后端类型 —— memory 或 hybrid（L1 LRU + L2 write-through） */
  backend: 'memory' | 'hybrid';
  /** 当前 L1 条目数 */
  size: number;
  /** L1 容量上限 */
  max: number;
  /** Active origin single-flight owners (diagnostic snapshot). */
  inflightCount?: number;
  entries: IsrCacheInspectionEntry[];
  invalidations: IsrCacheInspectionInvalidation[];
  /**
   * L2 entries —— hybrid 模式有内容；memory 模式空数组。
   * 由 inventory 端点按需异步拉取（getCacheInspection 自身只返回 L1 + invalidations 同步快照,
   * L2 通过专门的 inspectL2() 异步入口）。
   */
}

/**
 * 创建 ISR 缓存处理器（不绑定具体框架）
 */
export function createIsrCacheHandler(
  config: Partial<ISRConfig> | undefined,
  options: IsrCacheMiddlewareOptions = {}
): IsrCacheHandler {
  const fallbackTtl = options.defaultTtlSeconds === undefined ? 3600 : options.defaultTtlSeconds;
  const rules: RoutingRules = extractRoutingRules(config, fallbackTtl);
  const cache: IsrCacheStore =
    options.store ?? createMemoryCacheStore({ max: options.max ?? 1000 });
  const l2ReadTimeoutMs = options.l2ReadTimeoutMs ?? 100;
  const bgTimeoutMs = options.backgroundRevalidateTimeoutMs ?? 30_000;
  const hasExperiments =
    (!!config?.runtime?.experiments && Object.keys(config.runtime.experiments).length > 0) ||
    !!config?.runtime?.experimentManifest?.endpoint;
  const variantIsolation = options.variantIsolation ?? hasExperiments;
  const variantCookieName = options.variantCookieName ?? 'ab';
  const hostIsolation = options.hostIsolation ?? config?.runtime?.hostIsolation ?? false;
  const cacheNamespace = options.cacheNamespace ?? process.env.ISR_CACHE_NAMESPACE ?? 'default';
  // build version 嵌入 cache key：每次 deploy 后 APP_VERSION 不同 → 旧 cache 自然失效（永远 miss）→ 新 build 走 fresh render
  // CI 注入 APP_VERSION=<git sha>；本地开发不注入 → fallback 'dev'，所有 key 共享 'dev' 前缀（开发体验不受影响）
  const buildVersion = options.buildId ?? process.env.APP_VERSION ?? 'dev';
  const cacheKeyPrefix = `${ENGINE_CACHE_KEY_VERSION}:${cacheNamespace}:${buildVersion}:`;

  /** 后台重验证正在进行的 key 集合 —— 防止并发 STALE 请求重复触发多次 bg 拉取 */
  const revalidating = new Set<string>();
  let appliedPublication: string | undefined;
  let observedPublication: string | undefined;
  let observedIncarnation: string | undefined;
  const state = {
    invalidationGeneration: 0,
    reconcileContent(lease: CacheRenderLease) {
      const { incarnation, contentRevision, previousContentRevision, contentPublication } = lease;
      if (incarnation === observedIncarnation && contentRevision === observedPublication) return;
      // The exact scopes suffice only when the notification covered the whole gap.
      if (
        (observedIncarnation !== undefined && observedIncarnation !== incarnation) ||
        (contentRevision !== undefined &&
          (!contentPublication ||
            contentPublication !== appliedPublication ||
            previousContentRevision !== observedPublication))
      ) {
        invalidateContentCaches();
      }
      observedIncarnation = incarnation;
      observedPublication = contentRevision;
    },
  };
  const seeded = new Map<string, Promise<StaticSeedResult>>();
  const internalToken = randomBytes(24).toString('hex');
  const singleflightWaitMs = options.singleflightWaitMs ?? 5_000;
  if (
    options.coordinatedWaitMs !== undefined &&
    (!Number.isSafeInteger(options.coordinatedWaitMs) ||
      options.coordinatedWaitMs <= 0 ||
      options.coordinatedWaitMs > 2147483647)
  )
    throw new RangeError('invalid coordinatedWaitMs');
  const maxCachedBodyBytes = options.maxCachedBodyBytes ?? 5 * 1024 * 1024;
  const prefetchOnHit = options.prefetchOnHit;
  const prefetchCooldownMs = options.prefetchCooldownMs ?? 30_000;
  /**
   * 最近一次预热触发时间记录，用于冷却窗口去重。
   * LRU 上限 + ttl=冷却窗口：条目过期自动淘汰，防止动态路径唯一值暴增导致内存泄漏。
   */
  const prefetchCooldown = new LRUCache<string, number>({
    max: PREFETCH_COOLDOWN_TRACK_MAX,
    ttl: prefetchCooldownMs,
  });
  /**
   * MISS 回源 single-flight 锁 —— key 到 deferred promise；首请求开始渲染时注册,
   * captureAndStore.onFinish 触发 resolve，并发 follower 通过 await 该 promise + 重读 cache 实现 HIT 回放。
   */
  const inflightRegens = new Map<string, RenderSlot>();
  /**
   * bg revalidate 失败 cache key → 失败时间戳。LRU 上限防止失败 key 暴增导致内存泄漏。
   * STALE 路径在 BG_FAILURE_RECENT_WINDOW_MS 内会把响应头标记为 'swr-bg-failed-recent'，
   * 让 SRE 一眼区分 “正常 SWR 窗口” 和 “bg 重渲一直失败 → 用户持续看旧数据”。
   */
  const bgRevalidateFailures = new LRUCache<string, number>({ max: BG_FAILURE_TRACK_MAX });
  /**
   * target → 最近一次 invalidate 毫秒时间戳。给 inventory admin 端点暴露用。
   * key 形如 'path:/books/:id' / 'tag:books'，与 RevalidationError target 字符串一致。
   * LRU 上限防止 path/tag 唯一值暴增导致内存泄漏。
   */
  const invalidationLog = new LRUCache<string, number>({ max: INVALIDATION_LOG_MAX });

  const prepareInvalidation = (target: RevalidateTarget, durable: boolean): RevalidateTarget => {
    if (target.kind === 'path') {
      const pathname = contentPathname(target.value);
      target = { ...target, value: options.resolveInvalidationPath?.(pathname) ?? pathname };
    }
    // 不论清了多少条，都更新 invalidationLog —— inventory 端点能回答
    // “这个 target 上次被 revalidate 是什么时候”，即便本进程内没有匹配条目
    // （比如刚启动 / 或 entry 已经被 LRU 淘汰）。
    if (durable || !cache.coherence) state.invalidationGeneration++;
    invalidationLog.set(`${target.kind}:${target.value}`, Date.now());
    return target;
  };

  const staticSeedTag = options.staticSeed
    ? `__isr_path:${cacheNamespace}:__static_seed`
    : undefined;
  const responseTag = (target: RevalidateTarget) =>
    target.kind === 'path'
      ? `__isr_path:${cacheNamespace}:${stripRscSuffix(normalizePath(target.value))}`
      : target.value;

  const invalidateLocal = async (target: RevalidateTarget, durable = true): Promise<void> => {
    target = prepareInvalidation(target, durable);
    if (staticSeedTag) {
      if (!durable && cache.evictByTag) cache.evictByTag(staticSeedTag);
      else if (cache.invalidateByTag) await cache.invalidateByTag(staticSeedTag);
    }

    const tag = responseTag(target);
    if (!durable && cache.evictByTag) {
      cache.evictByTag(tag);
      return;
    }
    if (cache.invalidateByTag) {
      await cache.invalidateByTag(tag);
      return;
    }
    // Custom legacy stores without the explicit invalidation contract retain
    // their local enumeration semantics; built-in stores use the contract above.
    if (target.kind === 'path') {
      const normalized = normalizePath(target.value);
      const keys = [
        `${cacheKeyPrefix}GET:${normalized}`,
        `${cacheKeyPrefix}GET:${normalized}${RSC_URL_POSTFIX}`,
        `${cacheKeyPrefix}GET:${normalized}/${RSC_URL_POSTFIX}`,
        `${cacheKeyPrefix}HEAD:${normalized}`,
        `${cacheKeyPrefix}HEAD:${normalized}${RSC_URL_POSTFIX}`,
        `${cacheKeyPrefix}HEAD:${normalized}/${RSC_URL_POSTFIX}`,
      ];
      let cleared = 0;
      for (const key of Array.from(cache.keys())) {
        // 三种匹配：精确（无 query 无隔离后缀）、`?` 前缀（带 query）、`|` 前缀
        // （variant `|v=` / host `|h=` 隔离后缀）。失效语义对 variant/host 一律全清。
        if (keys.some(k => key === k || key.startsWith(`${k}?`) || key.startsWith(`${k}|`))) {
          if (cache.delete(key)) cleared++;
        }
      }
      logger.info(`🔁 ISR cache invalidate path=${normalized} → 清除 ${cleared} 条`);
    } else {
      let cleared = 0;
      for (const [key, entry] of Array.from(cache.entries())) {
        if (entry.tags.includes(target.value)) {
          cache.delete(key);
          cleared++;
        }
      }
      logger.info(
        `🔁 ISR cache invalidate tag=${target.value} → 精准清除 ${cleared} 条（按 tag 匹配）`
      );
    }
  };

  async function invalidatePublication(
    { id, scopes }: ContentPublication,
    durable = true
  ): Promise<void> {
    const targets = contentResponseTargets(scopes);
    if (!targets.length && !scopes.locales.length) return;
    appliedPublication = id;
    if (!targets.length) {
      // Dictionary changes also fence running renders that could have used old messages.
      if (durable || !cache.coherence) {
        state.invalidationGeneration++;
        if (durable) await cache.invalidateTags?.([], id);
      }
      return;
    }
    if (durable && cache.invalidateTags) {
      const tags = targets.map(target => responseTag(prepareInvalidation(target, durable)));
      if (staticSeedTag) tags.push(staticSeedTag);
      await cache.invalidateTags(tags, id);
      return;
    }
    const results = await Promise.allSettled(
      targets.map(target => invalidateLocal(target, durable))
    );
    const failures = results.flatMap(result =>
      result.status === 'rejected' ? [result.reason] : []
    );
    if (failures.length) throw new AggregateError(failures, 'Content response invalidation failed');
  }

  const protocol = cache.coherence ? 'response-v1' : undefined;
  const unregisterInvalidator = registerInvalidator(
    async target => {
      await invalidateLocal(target);
      await options.invalidationBus?.publish(protocol ? { ...target, protocol } : target);
    },
    async publication => {
      await invalidatePublication(publication);
      await options.invalidationBus?.publish({
        kind: 'content',
        value: publication.id,
        scopes: publication.scopes,
        ...(protocol && { protocol }),
      });
    },
    config?.runtime?.i18n
  );

  const unsubscribeBus = options.invalidationBus?.subscribe(async target => {
    const durable = target.protocol !== 'response-v1';
    if (target.kind === 'content') {
      invalidateContentCaches(target.scopes);
      await invalidatePublication({ id: target.value, scopes: target.scopes }, durable);
    } else {
      await invalidateLocal(target, durable);
    }
  });

  const context: HandleContext = {
    cache,
    rules,
    revalidating,
    l2ReadTimeoutMs,
    bgTimeoutMs,
    variantIsolation,
    experimentIndependentStaticSeed: config?.ssg?.experimentIndependent === true,
    variantCookieName,
    i18n: config?.runtime?.i18n,
    hostIsolation,
    metricRouteLabel: config?.server?.ops?.metrics?.routeLabel,
    cacheKeyPrefix,
    inflightRegens,
    singleflightWaitMs,
    coordinatedWaitMs: options.coordinatedWaitMs ?? 30_000,
    maxCachedBodyBytes,
    prefetchOnHit,
    prefetchCooldownMs,
    prefetchCooldown,
    bgRevalidateFailures,
    development: options.development ?? false,
    state,
    internalToken,
    pathTagPrefix: `__isr_path:${cacheNamespace}:`,
    staticSeed: options.staticSeed,
    staticSeedInfo: options.staticSeedInfo,
    staticSeedAdmission: options.staticSeedAdmission,
    seeded,
  };
  const handler = ((req: IncomingMessage, res: ServerResponse, next: Connect.NextFunction) => {
    void handleRequest(req, res, next, context).catch(err => {
      logger.warn('ISR cache handler 异常，回退到下游处理:', err);
      if (!res.headersSent) {
        setHeaderOnce(res, 'X-Cache-Status', 'BYPASS');
      }
      next();
    });
  }) as IsrCacheHandler;

  handler.clear = () => {
    state.invalidationGeneration++;
    // 释放所有等待 follower（让它们退出等待，自己重走 MISS）
    for (const slot of inflightRegens.values()) slot.resolve();
    inflightRegens.clear();
    cache.clear();
    // bg 失败 / invalidation log 清空：handler.clear 是 “重置全部缓存状态” 的语义,
    // 这两份附属状态不该残留。inventory 端点拍快照时会看到空集合。
    bgRevalidateFailures.clear();
    invalidationLog.clear();
    prefetchCooldown.clear();
  };
  handler.destroy = async () => {
    state.invalidationGeneration++;
    seeded.clear();
    unregisterInvalidator();
    unsubscribeBus?.();
    await options.invalidationBus?.destroy?.();
    for (const slot of inflightRegens.values()) slot.resolve();
    inflightRegens.clear();
    bgRevalidateFailures.clear();
    invalidationLog.clear();
    prefetchCooldown.clear();
    await cache.destroy();
  };
  handler.getCacheInspection = () => {
    const now = Date.now();
    const entries: IsrCacheInspectionEntry[] = [];
    for (const [key, entry] of cache.entries()) {
      let status: IsrCacheInspectionEntry['status'];
      if (now < entry.expiresAt) status = 'fresh';
      else if (now < entry.hardExpiresAt) status = 'stale';
      else status = 'expired';
      entries.push({
        key,
        storedAt: entry.storedAt,
        expiresAt: entry.expiresAt,
        hardExpiresAt: entry.hardExpiresAt,
        ageSeconds: Math.max(0, Math.floor((now - entry.storedAt) / 1000)),
        status,
        sizeBytes: entry.body.length,
        tags: entry.tags,
      });
    }
    const invalidations: IsrCacheInspectionInvalidation[] = [];
    for (const [target, ts] of invalidationLog.entries()) {
      invalidations.push({
        target,
        lastInvalidatedMs: ts,
        ageSeconds: Math.max(0, Math.floor((now - ts) / 1000)),
      });
    }
    return {
      now,
      backend: cache.backend,
      inflightCount: inflightRegens.size,
      size: cache.size,
      max: cache.max,
      entries,
      invalidations,
    };
  };
  handler.getL2Inspection = async (limit: number) => {
    if (cache.backend !== 'hybrid') return [];
    const items = await cache.inspectL2(limit);
    // 标注 onlyInL2：L2 有但本 pod L1 没有的 key（其他 pod 写的 / 本 pod LRU 已淘汰）
    const l1Keys = new Set(cache.keys());
    return items.map(it => ({
      key: it.key,
      sizeBytes: it.sizeBytes,
      ttlSecondsRemaining: it.ttlSecondsRemaining,
      onlyInL2: !l1Keys.has(it.key),
    }));
  };

  return handler;
}

/**
 * 创建 ISR 缓存 Vite 插件（dev 模式）
 */
export function createIsrCacheMiddleware(
  explicitConfig: Partial<ISRConfig> | undefined,
  options: IsrCacheMiddlewareOptions = {}
): Plugin {
  const hasExplicit = Boolean(explicitConfig && Object.keys(explicitConfig).length > 0);

  let mounted = false;
  let handler: IsrCacheHandler | null = null;
  let mounting: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  return {
    name: 'isr-cache-middleware',
    closeBundle() {
      if (closing) return closing;
      closing = (async () => {
        await mounting?.catch(() => undefined);
        const active = handler;
        handler = null;
        mounted = false;
        await active?.destroy();
      })().finally(() => {
        closing = undefined;
      });
      return closing;
    },
    handleHotUpdate() {
      handler?.clear();
    },
    async configureServer(server) {
      if (closing) await closing;
      if (mounted) return;
      if (mounting) return mounting;
      mounting = (async () => {
        let resolvedConfig: Partial<ISRConfig> | undefined = explicitConfig;
        if (!hasExplicit) {
          resolvedConfig = await loadConfig({ cwd: server.config.root });
          const rules = extractRoutingRules(
            resolvedConfig,
            options.defaultTtlSeconds === undefined ? 3600 : options.defaultTtlSeconds
          );
          logger.info(
            `📋 ISR cache: 自动加载 ssr.config.ts 成功（mode=${rules.globalMode}, overrides=${Object.keys(rules.routes).length}）`
          );
        }

        const opsConfig = resolveOpsConfig(resolvedConfig, 'development');
        const opsLimiter = getOpsRequestLimiter(opsConfig);
        const metricsAuth = createOpsAuthMiddleware('metrics', opsConfig);
        const nextHandler = createIsrCacheHandler(
          resolvedConfig,
          withRuntimeCacheOptions(resolvedConfig, { ...options, development: true })
        );
        try {
          // Prepare every dependency before a single middleware mount becomes visible.
          const inspector = opsConfig.inventory.enabled
            ? (await import('./createCacheInspectorMiddleware')).createCacheInspectorMiddleware(
                nextHandler,
                opsConfig
              )
            : undefined;
          handler = nextHandler;
          server.middlewares.use((req, res, next) => {
            if (handler !== nextHandler) return next();
            if (
              opsConfig.metrics.enabled &&
              stripQuery(req.url ?? '') === '/metrics' &&
              req.method === 'GET'
            ) {
              opsLimiter(req as never, res as never, error => {
                if (error) return next(error);
                metricsAuth(req as never, res as never, () => {
                  void sendPrometheusMetrics(
                    req.url ?? '/metrics',
                    res,
                    resolvedConfig?.server?.ops?.metrics?.profiles
                  );
                });
              });
              return;
            }
            if (inspector) {
              inspector(req, res, error => {
                if (error) next(error);
                else nextHandler(req, res, next);
              });
            } else nextHandler(req, res, next);
          });
          bindRuntimeOpsConfig(server, opsConfig);
          mounted = true;
          if (inspector) logger.info('🔍 ISR cache inventory 已启用：GET /__isr/cache/inventory');
        } catch (error) {
          if (handler === nextHandler) handler = null;
          await nextHandler
            .destroy()
            .catch(cleanupError => logger.warn('ISR cache setup cleanup failed', cleanupError));
          throw error;
        }
      })().finally(() => {
        mounting = undefined;
      });
      return mounting;
    },
  };
}

interface RenderSlot {
  promise: Promise<void>;
  resolve: () => void;
  replaceAfter?: number;
  retry?: boolean;
  busy?: boolean;
}

interface HandleContext {
  cache: IsrCacheStore;
  rules: RoutingRules;
  revalidating: Set<string>;
  l2ReadTimeoutMs: number;
  bgTimeoutMs: number;
  variantIsolation: boolean;
  experimentIndependentStaticSeed: boolean;
  variantCookieName: string;
  i18n?: I18nConfig;
  hostIsolation: boolean;
  metricRouteLabel?: (pathname: string) => string;
  cacheKeyPrefix: string;
  inflightRegens: Map<string, RenderSlot>;
  singleflightWaitMs: number;
  coordinatedWaitMs: number;
  maxCachedBodyBytes: number;
  prefetchOnHit?: (ctx: { path: string; cacheKey: string }) => string[] | Promise<string[]>;
  prefetchCooldownMs: number;
  prefetchCooldown: LRUCache<string, number>;
  /** bg revalidate 失败 cache key → 失败时间戳；STALE 路径计算 X-Cache-Stale-Reason 用 */
  bgRevalidateFailures: LRUCache<string, number>;
  development: boolean;
  state: { invalidationGeneration: number; reconcileContent(lease: CacheRenderLease): void };
  internalToken: string;
  pathTagPrefix: string;
  staticSeed?: IsrCacheMiddlewareOptions['staticSeed'];
  staticSeedInfo?: IsrCacheMiddlewareOptions['staticSeedInfo'];
  staticSeedAdmission?: IsrCacheMiddlewareOptions['staticSeedAdmission'];
  seeded: Map<string, Promise<StaticSeedResult>>;
}

interface StaticSeedDenial {
  statusCode: number;
  retryAfter?: string;
}
type StaticSeedResult = true | StaticSeedDenial;

function seedDenial(res: ServerResponse): StaticSeedDenial {
  const retryAfter = res.getHeader('Retry-After');
  return {
    statusCode: res.statusCode >= 400 && res.statusCode <= 599 ? res.statusCode : 503,
    retryAfter:
      typeof retryAfter === 'string' || typeof retryAfter === 'number'
        ? String(retryAfter)
        : undefined,
  };
}

function sendSeedDenial(res: ServerResponse, denial: StaticSeedDenial): void {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.statusCode = denial.statusCode;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (denial.retryAfter) res.setHeader('Retry-After', denial.retryAfter);
  res.end(
    JSON.stringify({
      error: denial.statusCode === 429 ? 'Too many requests' : 'Static seed admission unavailable',
    })
  );
}

/**
 * 单次请求的缓存处理
 */
async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  next: Connect.NextFunction,
  ctx: HandleContext
): Promise<void> {
  // Observe cancellation before the first asynchronous cache operation. A response
  // can close while L2, a seed, or a single-flight leader is still pending.
  let closed = false;
  const cleanupLifetime = (): void => {
    res.removeListener('close', markClosed);
  };
  const markClosed = (): void => {
    closed = true;
    res.removeListener('finish', cleanupLifetime);
  };
  res.once('close', markClosed);
  res.once('finish', cleanupLifetime);
  const isActive = (): boolean => !closed && !req.aborted && !res.destroyed && !res.writableEnded;
  if (!isActive()) return;
  const url = req.url || '/';
  const method = req.method || 'GET';

  // ─── prom-client：单一观测点 —— 响应结束时记录所有标签 ──────
  const startNs = process.hrtime.bigint();
  res.once('finish', () => {
    try {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      const route = stripRscSuffix(stripQuery(url)) || '/';
      const cache = String(res.getHeader('X-Cache-Status') || 'BYPASS');
      const mode = String(res.getHeader('X-Resolved-Mode') || 'unknown');
      recordHttpRequest({
        method,
        route: ctx.metricRouteLabel?.(route) ?? route,
        status: res.statusCode,
        mode,
        cache,
        durationMs,
      });
      cacheEntriesGauge.set({ backend: ctx.cache.backend }, ctx.cache.size);
      cacheRevalidatingGauge.set(ctx.revalidating.size);
    } catch {
      /* metrics 失败不能影响响应 */
    }
  });

  if ((method !== 'GET' && method !== 'HEAD') || isBypassPath(url)) {
    setHeaderOnce(res, 'X-Cache-Status', 'BYPASS');
    next();
    return Promise.resolve();
  }

  // A generation-bound Flight response is a one-request transport representation:
  // its stylesheet hrefs are stamped for exactly one client navigation generation.
  // Reading or writing it through the URL-keyed ISR cache would either lose that
  // generation (prefetch poisoning) or retain one entry per navigation forever.
  // Keep validation downstream so malformed headers still fail at the request parser.
  if (
    ctx.development &&
    stripQuery(url).endsWith(RSC_URL_POSTFIX) &&
    req.headers[DEV_STYLE_GENERATION_HEADER] !== undefined
  ) {
    setHeaderOnce(res, 'X-Cache-Status', 'BYPASS');
    next();
    return Promise.resolve();
  }

  const control = req.headers['cache-control'];
  const requestDirectives = control ? parseCacheDirectives(control) : undefined;
  const logicalPath = stripRscSuffix(stripQuery(url));
  const pragmaNoCache =
    control === undefined &&
    req.headers.pragma !== undefined &&
    parseCacheDirectives(req.headers.pragma).has('no-cache');
  if (
    hasPrivateRequest(req, ctx.variantCookieName, ctx.i18n, logicalPath) ||
    requestDirectives?.has('no-store') ||
    requestDirectives?.has('no-cache') ||
    pragmaNoCache
  ) {
    setHeaderOnce(res, 'X-Cache-Status', 'BYPASS');
    next();
    return;
  }

  let resolved = matchRouteRule(logicalPath, ctx.rules);

  // 运行时模式覆盖：?mode=isr|ssr|ssg
  // 用于开发 / 调试时临时观察不同模式的效果，不需要改 ssr.config
  const overrideMode = ctx.development ? parseModeOverride(url) : undefined;
  if (overrideMode) {
    resolved = { ...resolved, mode: overrideMode };
    setHeaderOnce(res, 'X-Mode-Source', 'query-override');
  } else {
    setHeaderOnce(res, 'X-Mode-Source', 'config');
  }
  setHeaderOnce(res, 'X-Resolved-Mode', resolved.mode);
  if (resolved.mode === 'ssg') setHeaderOnce(res, 'X-Served-By', 'ssg-runtime');

  if (!isCacheableMode(resolved.mode)) {
    setHeaderOnce(res, 'X-Cache-Status', 'BYPASS');
    next();
    return Promise.resolve();
  }

  const cacheKey = buildCacheKey(method, url, req, ctx);
  setHeaderOnce(res, 'X-Cache-Key', cacheKey);

  // 后台重验证请求：忽略所有缓存状态，强制 MISS 并重新入库
  const isBgRevalidate =
    String(req.headers[BG_REVALIDATE_HEADER] || '') === '1' &&
    req.headers['x-isr-internal-token'] === ctx.internalToken;
  if (isBgRevalidate) {
    setHeaderOnce(res, 'X-Cache-Status', 'REVALIDATING');
    await runMissPath(req, res, next, ctx, resolved, cacheKey, /* swrBgKey */ cacheKey, isActive);
    return;
  }

  let entry = ctx.cache.get(cacheKey);
  if (!entry && ctx.cache.getAsync) {
    try {
      // L2 读有硬上限：超时按 miss 处理，防止 Redis 抖动拖慢 HIT/STALE 路径
      entry = await raceWithTimeout(ctx.cache.getAsync(cacheKey), ctx.l2ReadTimeoutMs, () => {
        l2ReadTimeoutsTotal.inc();
      });
    } catch (err) {
      logger.warn(`ISR cache L2 read 失败 ${cacheKey}: ${(err as Error).message}`);
    }
  }
  if (!isActive()) return;
  const staticSeed = ctx.staticSeed;
  if (
    !entry &&
    ctx.state.invalidationGeneration === 0 &&
    resolved.mode === 'ssg' &&
    staticSeed &&
    (!ctx.staticSeedInfo || ctx.staticSeedInfo(logicalPath)) &&
    !url.includes('?') &&
    !url.endsWith(RSC_URL_POSTFIX) &&
    !ctx.hostIsolation &&
    (!ctx.variantIsolation ||
      (ctx.experimentIndependentStaticSeed &&
        // Only server assignments and the default bucket may create seed markers.
        (Object.keys(getRequestContext()?.experiments ?? {}).length > 0 ||
          !readCookie(req, ctx.variantCookieName))))
  ) {
    let seedTask = ctx.seeded.get(cacheKey);
    const leader = !seedTask;
    if (!seedTask) {
      // Reserve the task before admission yields, so followers never spend another quota.
      seedTask = Promise.resolve().then<StaticSeedResult>(async () => {
        try {
          if (ctx.staticSeedAdmission && !(await ctx.staticSeedAdmission(req, res)))
            return seedDenial(res);
        } catch (error) {
          logger.warn('SSG seed admission failed; refusing origin fallback', error);
          if (!res.headersSent && !res.writableEnded && !res.destroyed) {
            res.statusCode = 503;
            res.setHeader('Cache-Control', 'no-store');
            res.end('Static seed admission unavailable');
          } else if (!res.writableEnded && !res.destroyed) {
            res.destroy(error instanceof Error ? error : undefined);
          }
          return seedDenial(res);
        }
        if (!isActive()) return seedDenial(res);
        const generation = ctx.state.invalidationGeneration;
        if (generation !== 0) return true;
        const seed = await raceWithTimeout(
          staticSeed.call(
            ctx,
            logicalPath,
            String(res.getHeader('content-security-policy') || "default-src 'self'")
          ),
          ctx.l2ReadTimeoutMs
        );
        if (!seed) {
          ctx.seeded.delete(cacheKey);
          return true;
        }
        const lease = ctx.cache.coherence
          ? await raceWithTimeout(ctx.cache.coherence.beginRender(), ctx.l2ReadTimeoutMs)
          : undefined;
        if (lease && lease.revision !== '0') return true;
        if (generation !== ctx.state.invalidationGeneration) return true;
        const ttl = resolved.ttlSeconds * 1000;
        const seededEntry = {
          ...seed,
          tags: [...seed.tags, `${ctx.pathTagPrefix}__static_seed`],
          expiresAt: seed.storedAt + ttl,
          hardExpiresAt: seed.storedAt + ttl + resolved.swrSeconds * 1000,
          pathTag: `${ctx.pathTagPrefix}${logicalPath}`,
        };
        if (Date.now() >= seededEntry.hardExpiresAt) return true;
        if (ctx.cache.coherence) {
          if (lease && ctx.cache.coherence.seed)
            await raceWithTimeout(
              ctx.cache.coherence.seed(cacheKey, seededEntry, lease),
              ctx.l2ReadTimeoutMs
            );
        } else {
          ctx.cache.set(cacheKey, seededEntry);
        }
        return true;
      });
      ctx.seeded.set(cacheKey, seedTask);
    }
    try {
      const result = await seedTask;
      if (result !== true) {
        if (ctx.seeded.get(cacheKey) === seedTask) ctx.seeded.delete(cacheKey);
        // Fan out one bounded denial instead of making N followers retry N successive leaders.
        if (!leader && isActive()) sendSeedDenial(res, result);
        return;
      }
      if (!isActive()) return;
      entry = ctx.cache.getAsync
        ? await raceWithTimeout(ctx.cache.getAsync(cacheKey), ctx.l2ReadTimeoutMs)
        : ctx.cache.get(cacheKey);
    } catch (error) {
      if (ctx.seeded.get(cacheKey) === seedTask) ctx.seeded.delete(cacheKey);
      logger.warn('SSG build seed unavailable; rendering origin', error);
    }
  }
  if (!isActive()) return;
  const now = Date.now();

  // Request age constraints apply to every representation, including build seeds.
  // Rendering origin without cache admission preserves the shared entry for other requests.
  const maxAgeValues = requestDirectives?.get('max-age');
  if (maxAgeValues) {
    const valid = maxAgeValues.every(value => value !== undefined && /^\d+$/.test(value));
    const maxAge = valid ? Math.min(...maxAgeValues.map(value => Number(value))) : -1;
    const ageMs = entry ? Math.max(0, now - entry.storedAt) : Infinity;
    if (!entry || now >= entry.expiresAt || ageMs > maxAge * 1000) {
      setHeaderOnce(res, 'X-Cache-Status', 'BYPASS');
      next();
      return;
    }
  }

  // HIT
  if (entry && now < entry.expiresAt) {
    replayCachedEntry(ctx, res, entry, cacheKey, 'HIT');
    // 异步预热相关路径（不阻塞 client 响应）。仅普通 HIT 触发，预热请求自身命中 HIT 不再二次预热。
    const isPrefetchRequest = String(req.headers[PREFETCH_HEADER] || '') === '1';
    if (!isPrefetchRequest && ctx.prefetchOnHit) {
      triggerPrefetch(req, logicalPath, cacheKey, ctx);
    }
    return;
  }

  // STALE（TTL 已过但仍在 SWR 窗口内）：回放旧内容 + 后台异步重验证
  if (entry && now < entry.hardExpiresAt) {
    // reason 必须在 trigger 之前算 —— trigger 会把当前 key 加进 revalidating Set,
    // 那样本次请求自己看自己就成了 swr-bg-pending，语义反了。
    const reason = deriveStaleReason(cacheKey, ctx, now);
    replayCachedEntry(ctx, res, entry, cacheKey, 'STALE', reason);
    triggerBackgroundRevalidation(req, cacheKey, ctx);
    return;
  }

  // 硬过期：剔除并走 MISS
  if (entry && !ctx.cache.coherence) {
    ctx.cache.delete(cacheKey);
  }

  // ─── MISS single-flight：并发 MISS 合并成 1 次回源 ───
  // 首请求注册 inflight，后续 follower 等其完成后重读 cache HIT 回放。
  // 本地缓存超时允许独立渲染。共享缓存持有有效租约期间不得并发回源。
  let ownedSlot: RenderSlot | undefined;
  if (ctx.singleflightWaitMs > 0) {
    const deadline = performance.now() + renderWait(ctx);
    for (;;) {
      const existing = ctx.inflightRegens.get(cacheKey);
      // A hung renderer can outlive its Redis key. Let one new local
      // requester run election again once the maximum renewal horizon passes.
      if (
        !existing ||
        (existing.replaceAfter !== undefined && performance.now() >= existing.replaceAfter)
      )
        break;
      const remaining = deadline - performance.now();
      if (remaining > 0) await raceWithTimeout(existing.promise, remaining);
      if (!isActive()) return;
      let recheck = ctx.cache.get(cacheKey);
      if (!recheck && ctx.cache.getAsync) {
        try {
          recheck = await raceWithTimeout(ctx.cache.getAsync(cacheKey), ctx.l2ReadTimeoutMs, () => {
            l2ReadTimeoutsTotal.inc();
          });
        } catch {
          /* L2 读失败按 miss 处理 */
        }
      }
      if (!isActive()) return;
      const nowAfter = Date.now();
      if (recheck && nowAfter < recheck.expiresAt) {
        replayCachedEntry(ctx, res, recheck, cacheKey, 'HIT');
        return;
      }
      if (recheck && nowAfter < recheck.hardExpiresAt) {
        replayCachedEntry(
          ctx,
          res,
          recheck,
          cacheKey,
          'STALE',
          deriveStaleReason(cacheKey, ctx, nowAfter)
        );
        return;
      }
      if (ctx.cache.coherence?.claim) {
        if (ctx.cache.coherence.renew) {
          if (
            existing.busy ||
            ctx.inflightRegens.get(cacheKey) === existing ||
            performance.now() >= deadline
          ) {
            renderBusy(res);
            return;
          }
          // A disconnected or superseded leader produced no shareable result.
          // Re-enter election synchronously, preserving this follower's deadline.
          if (existing.retry) continue;
        }
        // Successful private/no-store responses must still render independently.
        res.setHeader('X-Cache-Status', 'BYPASS');
        next();
        return;
      }
      break; // Local-only fallback.
    }
    // 注册自己为 leader —— deferred resolver 模式：先声明再被 Promise 构造器覆盖
    let resolveFn!: () => void;
    const promise = new Promise<void>(resolve => {
      resolveFn = resolve;
    });
    ownedSlot = { promise, resolve: resolveFn };
    if (ctx.cache.coherence?.renew) ownedSlot.replaceAfter = deadline + renderTtl(ctx, false);
    ctx.inflightRegens.set(cacheKey, ownedSlot);
  }

  await runMissPath(req, res, next, ctx, resolved, cacheKey, null, isActive, ownedSlot);
}

function renderWait(ctx: HandleContext) {
  return ctx.cache.coherence?.renew ? ctx.coordinatedWaitMs : ctx.singleflightWaitMs;
}

function renderBusy(res: ServerResponse) {
  res
    .writeHead(503, { 'Retry-After': '1', 'Cache-Control': 'no-store', 'X-Cache-Status': 'BYPASS' })
    .end();
}

function renderTtl(ctx: HandleContext, background: boolean) {
  const window = background ? ctx.bgTimeoutMs : ctx.singleflightWaitMs;
  return Math.ceil(ctx.cache.coherence?.renew ? Math.min(window, 1000) : window);
}

// Only one heartbeat may be in flight. Never revive a lost reservation, nor
// hold a key indefinitely when the renderer hangs or the process disappears.
function keepReservation(
  ctx: HandleContext,
  key: string,
  lease: CacheRenderLease,
  background: boolean
) {
  const store = ctx.cache.coherence;
  const renew = store?.renew?.bind(store);
  if (!renew) return;
  const ttl = renderTtl(ctx, background);
  const deadline = performance.now() + (background ? ctx.bgTimeoutMs : ctx.coordinatedWaitMs);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    timer = setTimeout(
      async () => {
        if (stopped || performance.now() >= deadline) return;
        try {
          const renewed = await renew(key, lease, ttl);
          if (renewed && !stopped) schedule();
        } catch (error) {
          logger.warn('Render reservation renewal failed', error);
        }
      },
      Math.max(1, Math.floor(ttl / 3))
    );
    timer.unref?.();
  };
  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

// One local leader per key competes for a short Redis reservation. Contenders
// read only committed, validated responses. Failure or timeout never permits an
// unfenced write. Background requests have already served their stale response.
async function reserveRender(
  ctx: HandleContext,
  key: string,
  res: ServerResponse,
  background: boolean,
  isActive: () => boolean
): Promise<CacheRenderLease | undefined> {
  const store = ctx.cache;
  const coherence = store.coherence;
  if (!coherence) return;
  if (!coherence.claim || !coherence.release || !store.getAsync || !(ctx.singleflightWaitMs > 0))
    return raceWithTimeout(coherence.beginRender(), ctx.l2ReadTimeoutMs);

  const started = performance.now();
  const deadline = started + renderWait(ctx);
  const ttl = renderTtl(ctx, background);
  const release = (lease: CacheRenderLease) => {
    void coherence
      .release?.(key, lease)
      .catch(error => logger.warn('Render reservation release failed', error));
  };
  // Check promptly during short renders. Bound polling for slow origins.
  let backoff = 4;
  while (isActive()) {
    const claim = coherence.claim(key, ttl);
    const lease = await raceWithTimeout(claim, ctx.l2ReadTimeoutMs);
    if (lease === undefined) {
      // A timed-out Redis write might still have succeeded.
      void claim
        .then(late => {
          if (late) release(late);
        })
        .catch(() => undefined);
      return;
    }
    if (lease) {
      // Close the race between our initial MISS and the previous owner's commit.
      let keep = false;
      try {
        if (!isActive()) return;
        const current = await raceWithTimeout(store.getAsync(key), ctx.l2ReadTimeoutMs);
        if (!isActive()) return;
        if (current && current.expiresAt > Date.now()) {
          if (background) res.writeHead(204).end();
          else replayCachedEntry(ctx, res, current, key, 'HIT');
          return;
        }
        keep = true;
        return lease;
      } finally {
        if (!keep) release(lease);
      }
    }
    if (!isActive()) return;
    if (background) {
      res.writeHead(204).end();
      return;
    }
    // A read sees a publication immediately. Avoid a second Lua call on
    // every poll while the current owner is still likely to be rendering.
    const nextClaim = performance.now() + Math.min(50, ttl / 3);
    do {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        if (coherence.renew) renderBusy(res);
        return;
      }
      await new Promise(resolve =>
        setTimeout(resolve, Math.min(remaining, backoff + Math.random() * 2))
      );
      if (!isActive()) return;
      const fresh = await raceWithTimeout(store.getAsync(key), ctx.l2ReadTimeoutMs);
      if (!isActive()) return;
      if (fresh && fresh.expiresAt > Date.now()) {
        replayCachedEntry(ctx, res, fresh, key, 'HIT');
        return;
      }
      if (performance.now() - started > 60) backoff = Math.min(backoff * 2, 50);
    } while (isActive() && performance.now() < Math.min(nextClaim, deadline));
  }
}

/**
 * MISS 路径：放行到下游渲染 + 捕获字节入缓存
 */
async function runMissPath(
  _req: IncomingMessage,
  res: ServerResponse,
  next: Connect.NextFunction,
  ctx: HandleContext,
  resolved: ResolvedRouteRule,
  cacheKey: string,
  bgRevalidateKey: string | null,
  isActive: () => boolean,
  ownedSlot?: RenderSlot
): Promise<void> {
  if (!res.getHeader('X-Cache-Status')) {
    res.setHeader('X-Cache-Status', 'MISS');
  }
  const ttl = resolved.ttlSeconds;
  const swr = resolved.swrSeconds;
  let admission: Promise<unknown> | undefined;

  // Single-flight 释放：无论入缓存成功/失败/响应中断，本次 leader 渲染结束后
  // 必须释放 inflight 锁，否则 follower 永远等不到 promise resolve。
  // 用 res.once('close') 兜底（client 中断 / OOM 等异常退出场景）。
  //
  // 关键：仅当本次是 normal MISS leader（bgRevalidateKey === null）时才释放——
  // bg 重验证路径不持有 inflight，若误释放会清掉一个并发 MISS leader 注册的 slot，
  // 导致 follower 提前唤醒读到过时缓存。
  const slot = bgRevalidateKey === null ? ownedSlot : undefined;
  if (slot) {
    // 用闭包绑定首次注册的 slot 引用，避免后续错释放
    let released = false;
    const releaseSingleflight = (): void => {
      if (released) return;
      released = true;
      res.removeListener('close', onClose);
      res.removeListener('finish', onFinish);
      // 仅在 map 里仍是同一 slot 时才删除（防御并发清理 / handler.clear）
      if (ctx.inflightRegens.get(cacheKey) === slot) {
        ctx.inflightRegens.delete(cacheKey);
      }
      slot.resolve();
    };
    const onClose = (): void => {
      if (!res.writableFinished) {
        slot.retry = true;
        releaseSingleflight();
      }
    };
    const onFinish = (): void => {
      if (res.statusCode === 503) slot.busy = true;
      if (admission) void admission.finally(releaseSingleflight).catch(() => undefined);
      else releaseSingleflight();
    };
    res.once('close', onClose);
    res.once('finish', onFinish);
  }

  let renderLease: CacheRenderLease | undefined;
  if (ctx.cache.coherence) {
    try {
      renderLease = await reserveRender(ctx, cacheKey, res, bgRevalidateKey !== null, isActive);
    } catch (error) {
      logger.warn('Response cache render admission unavailable; rendering without cache', error);
    }
  }
  let committed = false;
  if (renderLease?.owner) {
    const lease = renderLease;
    if (slot && ctx.cache.coherence?.renew) {
      slot.replaceAfter = performance.now() + ctx.coordinatedWaitMs + renderTtl(ctx, false);
    }
    const stop = keepReservation(ctx, cacheKey, lease, bgRevalidateKey !== null);
    const release = () => {
      stop?.();
      if (!committed)
        void ctx.cache.coherence
          ?.release?.(cacheKey, lease)
          .catch(error => logger.warn('Render reservation release failed', error));
    };
    if (!isActive()) {
      release();
      return;
    }
    const finish = () => {
      res.removeListener('finish', finish);
      res.removeListener('close', finish);
      if (admission) void admission.then(release, release);
      else release();
    };
    res.once('close', finish);
    res.once('finish', finish);
  }
  if (!isActive()) return;
  if (ctx.cache.coherence && !renderLease) res.setHeader('X-Cache-Status', 'BYPASS');
  if (renderLease) ctx.state.reconcileContent(renderLease);

  const renderGeneration = ctx.state.invalidationGeneration;
  runWithTagStore(() => {
    captureAndStore(res, ctx.maxCachedBodyBytes, cacheKey, captured => {
      if (captured.overflow || renderGeneration !== ctx.state.invalidationGeneration) return;
      if (hasPrivateResponse(captured.headers)) return;
      const requestContext = getRequestContext();
      if (requestContext?.userId || requestContext?.sessionToken || requestContext?.sessionUser)
        return;
      if (captured.statusCode !== 200) return;
      const ct = String(captured.headers['content-type'] || '');
      if (!ct.includes('text/html') && !ct.includes('text/x-component')) return;

      // 用户态响应禁止缓存：含 Set-Cookie 的响应意味着服务端在给本次请求者下发
      // session/CSRF token/身份识别。若入缓存，后续 HIT 回放会把 cookie 发给其他用户，
      // 等同于跨账号会话泄露（高危）。
      //
      // 例外：bootstrap `anon` cookie（A/B 分桶用的浏览器维度 UUID）—— engine 入口
      // 在 cookie 缺失时落一次，cookie 本身只是 identity anchor，跟用户身份 / 鉴权
      // 解耦。从 captured.headers 里把 anon 这一条 Set-Cookie 剥掉再存：
      //   - live 响应到 client 仍然带 Set-Cookie（浏览器收到 cookie）
      //   - cached body + headers 不带 anon Set-Cookie（多用户共享 cache entry 安全）
      // cache key 走 ctx.experiments digest 隔离不同变体，保证不会跨变体串货。
      stripBootstrapAnonCookie(captured.headers);
      if (hasSetCookie(captured.headers)) {
        logger.info(
          `⏭️  ISR cache skip ${cacheKey} —— 响应含 Set-Cookie（用户态响应不可共享缓存）`
        );
        return;
      }

      // CSR shell / fallback 响应是最后一道自救，不是页面内容的可共享快照。
      // 一旦写进 ISR cache，后续正常请求可能 HIT 到降级壳，造成缓存污染。
      if (
        String(captured.headers['x-fallback-used'] || '').toLowerCase() === 'true' ||
        String(captured.headers['x-render-strategy'] || '').toLowerCase() === 'csr-shell'
      ) {
        logger.info(
          `⏭️  ISR cache skip ${cacheKey} —— 响应为 fallback/csr-shell（降级壳不可写入 ISR 缓存）`
        );
        return;
      }

      // 渲染期 Server Component 调用了 markUncacheable() —— 比如上游接口失败、
      // 渲染了降级 UI —— 跳过入缓存，避免错误内容被反复 HIT 回放
      if (isUncacheable()) {
        logger.info(
          `⏭️  ISR cache skip ${cacheKey} —— Server Component 调用了 markUncacheable()，本次响应正常返回但不写入 ISR 缓存`
        );
        return;
      }

      const tags = collectTags();
      const now = Date.now();
      const cached: CachedEntry = {
        body: captured.body,
        statusCode: captured.statusCode,
        headers: captured.headers,
        contentType: ct,
        storedAt: now,
        expiresAt: now + ttl * 1000,
        hardExpiresAt: now + (ttl + swr) * 1000,
        tags,
        pathTag: `${ctx.pathTagPrefix}${stripRscSuffix(stripQuery(_req.url || '/'))}`,
        staticSeedUntil:
          resolved.mode === 'ssg' && !(_req.url || '').includes('?')
            ? (() => {
                const info = ctx.staticSeedInfo?.(stripRscSuffix(stripQuery(_req.url || '/')));
                return info ? info.generatedAt + (ttl + swr) * 1000 : undefined;
              })()
            : undefined,
        nonceTemplate: ct.includes('text/html')
          ? compileCspNonceTemplate(
              String(captured.headers['content-security-policy'] || ''),
              captured.body
            )
          : undefined,
      };
      const recordAdmission = (stored: boolean) =>
        logger.debug(
          `ISR cache admission ${stored ? 'stored' : 'superseded'} ${cacheKey} (mode=${resolved.mode}, ttl=${ttl}s, swr=${swr}s, size=${captured.body.length}B)`
        );
      if (ctx.cache.coherence) {
        if (!renderLease) return;
        admission = ctx.cache.coherence
          .commit(cacheKey, cached, renderLease)
          .then(stored => {
            committed = stored;
            if (!stored && slot) slot.retry = true;
            recordAdmission(stored);
          })
          .catch(error => {
            logger.warn(`Response cache admission failed for ${cacheKey}`, error);
          });
      } else {
        ctx.cache.set(cacheKey, cached);
        recordAdmission(true);
      }

      // 本次是后台重验证：标记 in-flight 结束
      if (bgRevalidateKey) {
        ctx.revalidating.delete(bgRevalidateKey);
      }
    });

    next();
  });
}

/**
 * 后台发起一次内部 HTTP 请求，带 sentinel 头；中间件见到该头直接走 MISS 路径
 *
 * 生命周期保障：
 *   - bg 请求与响应自身有 error/end 监听，正常路径清 `revalidating`
 *   - 额外挂 `safetyTimer`（默认 30s），防止底层 socket hang / 上游永不响应导致
 *     `revalidating` 永不清，后续 STALE 请求不再触发重渲
 *   - 同时给 bgReq 挂 `setTimeout` + `destroy`，让 socket 层也能主动释放
 */
function triggerBackgroundRevalidation(
  req: IncomingMessage,
  cacheKey: string,
  ctx: HandleContext
): void {
  if (ctx.revalidating.has(cacheKey)) {
    return;
  }
  ctx.revalidating.add(cacheKey);

  const path = req.url || '/';
  const hostname = req.socket.localAddress || '127.0.0.1';
  const port = req.socket.localPort || 80;

  let released = false;
  /**
   * release(success):
   *   success=true  → 清除 bgRevalidateFailures 中的失败标记（恢复正常）
   *   success=false → 写入失败时间戳，让后续 STALE 请求标记为 swr-bg-failed-recent
   * 任意路径只生效一次（released flag），多 listener 重复 release 安全。
   */
  const release = (success: boolean): void => {
    if (released) return;
    released = true;
    ctx.revalidating.delete(cacheKey);
    if (success) {
      ctx.bgRevalidateFailures.delete(cacheKey);
    } else {
      ctx.bgRevalidateFailures.set(cacheKey, Date.now());
    }
  };
  const safetyTimer = setTimeout(() => {
    logger.warn(`ISR bg revalidate ${cacheKey} 超时 ${ctx.bgTimeoutMs}ms，强制释放 in-flight`);
    release(false);
  }, ctx.bgTimeoutMs);
  if (typeof safetyTimer.unref === 'function') safetyTimer.unref();

  setImmediate(() => {
    try {
      const bgReq = http.request(
        {
          hostname: hostname || 'localhost',
          port,
          path,
          method: req.method === 'HEAD' ? 'HEAD' : 'GET',
          headers: {
            ...refreshHeaders(req, ctx),
            [BG_REVALIDATE_HEADER]: '1',
          },
          timeout: ctx.bgTimeoutMs,
        },
        bgRes => {
          bgRes.on('data', chunk => void chunk);
          bgRes.on('end', () => {
            clearTimeout(safetyTimer);
            // 5xx / 4xx 视为失败 —— cache 不会被新内容覆盖，下一个 STALE 请求应该
            // 知道 “上游有问题，看到的旧数据可能持续显示” 而不是 “一切正常”。
            const status = bgRes.statusCode ?? 0;
            const ok = status >= 200 && status < 400;
            release(ok);
            logger.debug(`♻️ ISR bg revalidate done ${cacheKey} (status=${status}, ok=${ok})`);
          });
          bgRes.on('error', () => {
            clearTimeout(safetyTimer);
            release(false);
          });
        }
      );
      bgReq.on('error', err => {
        clearTimeout(safetyTimer);
        logger.warn(`ISR bg revalidate ${cacheKey} 发起失败: ${(err as Error).message}`);
        release(false);
      });
      bgReq.on('timeout', () => {
        logger.warn(`ISR bg revalidate ${cacheKey} socket timeout`);
        bgReq.destroy();
      });
      bgReq.end();
    } catch (err) {
      clearTimeout(safetyTimer);
      logger.warn(`ISR bg revalidate ${cacheKey} 调度异常`, err);
      release(false);
    }
  });
}

/**
 * 异步预热相关路径 —— HIT 命中时调用。
 * 通过用户提供的 prefetchOnHit 回调拿到目标路径数组，对每个目标发起内部 HTTP 请求
 * （带 PREFETCH_HEADER sentinel），让 ISR 中间件按 MISS 路径自然填缓存。
 *
 * 防自激：sentinel header 在 HIT 时检测，不再触发二级预热
 * 防风暴：同目标在 prefetchCooldownMs 窗口内只触发一次
 * 防回压：每个目标用独立 setImmediate 调度，不阻塞调用者
 */
function triggerPrefetch(
  req: IncomingMessage,
  sourcePath: string,
  sourceCacheKey: string,
  ctx: HandleContext
): void {
  const prefetchOnHit = ctx.prefetchOnHit;
  if (!prefetchOnHit) return;
  const hostname = req.socket.localAddress || '127.0.0.1';
  const port = req.socket.localPort || 80;

  setImmediate(async () => {
    let targets: string[] = [];
    try {
      const result = await prefetchOnHit({ path: sourcePath, cacheKey: sourceCacheKey });
      if (Array.isArray(result)) targets = result;
    } catch (err) {
      logger.warn(`ISR prefetch hook 执行失败 from=${sourcePath}`, err);
      return;
    }

    const now = Date.now();
    for (const target of targets) {
      if (typeof target !== 'string' || !target.startsWith('/')) continue;
      const lastFire = ctx.prefetchCooldown.get(target);
      if (lastFire && now - lastFire < ctx.prefetchCooldownMs) continue;
      ctx.prefetchCooldown.set(target, now);

      try {
        const prefetchReq = http.request(
          {
            hostname: hostname || 'localhost',
            port,
            path: target,
            method: 'GET',
            headers: {
              ...refreshHeaders(req, ctx),
              [PREFETCH_HEADER]: '1',
            },
            timeout: 15_000,
          },
          prefetchRes => {
            // 必须 drain 以让 socket 进入 keep-alive 池
            prefetchRes.on('data', chunk => void chunk);
            prefetchRes.on('end', () => {
              logger.debug(
                `🔥 ISR prefetch ${target} (status=${prefetchRes.statusCode}, from=${sourcePath})`
              );
            });
            prefetchRes.on('error', () => {
              /* 不要阻断主响应，吞掉 */
            });
          }
        );
        prefetchReq.on('error', err => {
          logger.warn(`ISR prefetch ${target} 发起失败: ${(err as Error).message}`);
        });
        prefetchReq.on('timeout', () => prefetchReq.destroy());
        prefetchReq.end();
      } catch (err) {
        logger.warn(`ISR prefetch ${target} 调度异常`, err);
      }
    }
  });
}

/**
 * 重放已缓存条目到响应
 *
 * `staleReason` 仅在 status=STALE 时使用：
 *   - swr-fresh：刚进入 SWR 窗口，bg 还没启
 *   - swr-bg-pending：本进程已经在跑 bg revalidate（revalidating Set 命中）
 *   - swr-bg-failed-recent：上一次 bg revalidate 在 60s 内失败 / 超时
 *
 * 出参写到 X-Cache-Stale-Reason，让 SRE 在 Grafana / 浏览器 devtools 一眼区分
 * “正常 SWR 流量” 和 “上游持续故障，用户在持续看旧数据”。
 */
function replayCachedEntry(
  ctx: HandleContext,
  res: ServerResponse,
  entry: CachedEntry,
  cacheKey: string,
  status: 'HIT' | 'STALE',
  staleReason?: StaleReason
): void {
  try {
    replayEntry(res, entry, cacheKey, status, staleReason);
  } catch (error) {
    ctx.cache.delete(cacheKey);
    throw error;
  }
}

function replayEntry(
  res: ServerResponse,
  entry: CachedEntry,
  cacheKey: string,
  status: 'HIT' | 'STALE',
  staleReason?: StaleReason
): void {
  res.statusCode = entry.statusCode;
  const freshPolicy = String(res.getHeader('content-security-policy') || '');
  const cachedPolicy = String(entry.headers['content-security-policy'] || '');
  const freshNonce = freshPolicy.match(/'nonce-([^']+)'/)?.[1];
  const oldNonce = cachedPolicy.match(/'nonce-([^']+)'/)?.[1];
  // Flight has no HTML nonce slots, but its policy must also be request-local.
  const refreshPolicy = !!(freshNonce && oldNonce);
  const refreshNonce = refreshPolicy && entry.contentType.includes('text/html');
  if (refreshNonce && oldNonce) {
    if (entry.nonceTemplate && entry.nonceTemplate.nonce !== oldNonce) {
      throw new Error('Cached nonce template does not match its security policy');
    }
    if (!entry.nonceTemplate && entry.body.includes(Buffer.from(oldNonce, 'ascii'))) {
      throw new Error('Nonce-bound cached response is missing its template metadata');
    }
  }
  for (const [name, value] of Object.entries(entry.headers)) {
    const lower = name.toLowerCase();
    if (
      lower === 'x-cache-status' ||
      lower === 'x-cache-key' ||
      lower === 'x-cache-age' ||
      lower === 'x-cache-stale-reason' ||
      lower === 'content-length' ||
      (lower === 'content-security-policy' && refreshPolicy)
    ) {
      continue;
    }
    try {
      if (lower === 'server-timing')
        res.appendHeader(name, typeof value === 'number' ? String(value) : value);
      else res.setHeader(name, value);
    } catch {
      // 某些头只能在写之前设置；失败忽略
    }
  }
  res.setHeader('X-Cache-Status', status);
  res.setHeader('X-Cache-Key', cacheKey);
  res.setHeader('X-Cache-Age', String(Math.floor((Date.now() - entry.storedAt) / 1000)));
  if (status === 'STALE' && staleReason) {
    res.setHeader('X-Cache-Stale-Reason', staleReason);
  }
  const nonce = refreshNonce ? freshNonce : undefined;
  const encoded = encodeCachedResponse(res, entry, nonce);
  res.end(
    encoded ??
      (nonce && entry.nonceTemplate
        ? instantiateCspNonceTemplate(entry.body, entry.nonceTemplate, nonce)
        : entry.body)
  );
}

/** 根据当前 ctx 状态推导 STALE 原因。同步、纯函数 —— 调一次就有答案。*/
function deriveStaleReason(cacheKey: string, ctx: HandleContext, now: number): StaleReason {
  if (ctx.revalidating.has(cacheKey)) return 'swr-bg-pending';
  const lastFail = ctx.bgRevalidateFailures.get(cacheKey);
  if (lastFail !== undefined && now - lastFail < BG_FAILURE_RECENT_WINDOW_MS) {
    return 'swr-bg-failed-recent';
  }
  return 'swr-fresh';
}

interface Captured {
  body: Buffer;
  statusCode: number;
  headers: Record<string, string | number | string[]>;
  /** 累计字节超过 maxBytes 时为 true —— 调用方应跳过入缓存。已写到 client 的字节不受影响。*/
  overflow: boolean;
}

/**
 * 监听 res.write/end 累积响应字节，结束时通过 onFinish 回调出 body + 头给入缓存逻辑。
 *
 * 内存保护：累计 size 超过 `maxBytes` 立刻**丢弃 chunks 数组并标记 overflow**，
 * 此后写入的字节仍正常推送到 client（不影响响应），但不再驻留。这样：
 *   - 慢 client + 巨型响应不会让 Node 堆持续膨胀
 *   - 并发 MISS 多份巨响应不会叠加 OOM
 *
 * `maxBytes <= 0` 时禁用上限（保留旧行为）。
 */
function captureAndStore(
  res: ServerResponse,
  maxBytes: number,
  cacheKey: string,
  onFinish: (captured: Captured) => void
): void {
  let chunks: Buffer[] | null = [];
  let totalBytes = 0;
  let overflow = false;
  let captureEnded = false;
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);

  const ingest = (chunk: unknown, encoding: unknown): void => {
    if (!chunk || overflow) return;
    let buf: Buffer;
    if (typeof chunk === 'string') {
      buf = Buffer.from(
        chunk,
        typeof encoding === 'string' ? (encoding as BufferEncoding) : undefined
      );
    } else if (isUint8Array(chunk)) {
      buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    } else {
      return;
    }
    totalBytes += buf.length;
    if (maxBytes > 0 && totalBytes > maxBytes) {
      overflow = true;
      chunks = null; // 释放已累积的字节给 GC
      logger.info(
        `⏭️  ISR cache skip ${cacheKey} —— 响应大小 ${totalBytes}B 超过 maxCachedBodyBytes=${maxBytes}B（不入缓存，但响应正常发往 client）`
      );
      return;
    }
    // overflow=false 路径：chunks 必非 null（chunks=null 仅发生在 overflow=true 分支）
    if (chunks) chunks.push(buf);
  };

  res.write = function patchedWrite(...args: unknown[]): boolean {
    if (!captureEnded && !res.destroyed && !res.writableEnded) ingest(args[0], args[1]);
    return (originalWrite as (...a: unknown[]) => boolean)(...args);
  } as typeof res.write;

  res.end = function patchedEnd(...args: unknown[]): ServerResponse {
    const shouldCapture = !captureEnded && !res.destroyed && !res.writableEnded;
    if (shouldCapture) {
      ingest(args[0], args[1]);
      // Compression can still be flushing after the application has ended the response.
      captureEnded = true;
    }
    // Preserve Node's complete argument list, including end(callback) and end().
    const response = (originalEnd as (...a: unknown[]) => ServerResponse)(...args);
    if (!shouldCapture || res.destroyed) return response;
    try {
      // 由于 cache 中间件在 compression 之后挂载，res.write 拦截到的 chunk 是 *压缩前*
      // 的原始字节，但 res.getHeaders() 此时已经包含了 compression 添加的 content-encoding /
      // content-length。直接保存这两个头会导致 replay 时 "原始字节 + 压缩头" 的不匹配
      // （浏览器报 ERR_CONTENT_DECODING_FAILED）。
      // 这里在 store 时就剥离这两项，让 replay 时下游 compression 中间件根据当前请求的
      // Accept-Encoding 重新协商压缩。
      const headers = { ...(res.getHeaders() as Record<string, string | number | string[]>) };
      delete headers['content-encoding'];
      delete headers['Content-Encoding'];
      delete headers['content-length'];
      delete headers['Content-Length'];
      // Browser navigation traces belong to the live request, never the cached response.
      const timings = headers['server-timing'];
      if (timings !== undefined) {
        const metrics = (Array.isArray(timings) ? timings : [String(timings)])
          .map(value =>
            value.replace(/(?:^|,\s*)isrtrace;desc="[0-9a-z-]+"(?=,|$)/gi, '').replace(/^,\s*/, '')
          )
          .filter(Boolean);
        if (metrics.length) headers['server-timing'] = metrics;
        else delete headers['server-timing'];
      }

      // overflow=false 路径上 chunks 必非 null —— 用 ?? [] 让类型系统能证明
      const safeChunks = chunks ?? [];
      onFinish({
        body: overflow
          ? Buffer.alloc(0)
          : safeChunks.length === 1
            ? safeChunks[0]
            : Buffer.concat(safeChunks),
        statusCode: res.statusCode,
        headers,
        overflow,
      });
    } catch (err) {
      logger.warn('ISR cache 存储回调异常:', err);
    }
    return response;
  } as typeof res.end;
}

// ── 工具函数 ──

function isCacheableMode(mode: RenderModeType): boolean {
  return mode === 'isr' || mode === 'ssg';
}

function isBypassPath(url: string): boolean {
  const p = stripRscClientReferenceCacheSuffix(stripQuery(url));
  if (p.startsWith('/@')) return true;
  if (p.startsWith('/__vite')) return true;
  if (p.startsWith('/__isr')) return true;
  if (p.startsWith('/_/')) return true; // engine 内部端点（图片优化 / 字体等）
  if (p === '/metrics') return true; // prom-client scrape
  if (p === '/health') return true;
  if (p === '/sitemap.xml' || p === '/robots.txt') return true;
  if (p.startsWith('/node_modules/.vite')) return true;
  if (p.includes('/.vite/')) return true;
  if (
    /\.(js|mjs|cjs|ts|tsx|jsx|json|map|css|scss|sass|less|stylus|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|eot|mp3|mp4|webm|ogg|wasm|zip|pdf)(\?|$)/i.test(
      p
    )
  ) {
    return true;
  }
  return false;
}

/**
 * 从 URL 查询字符串解析 `mode=isr|ssr|ssg` 开发调试覆盖
 * csr 不在用户级 mode 列表（是 server 崩溃时的内部 fallback）
 */
function parseModeOverride(url: string): RenderModeType | undefined {
  const qIdx = url.indexOf('?');
  if (qIdx === -1) return undefined;
  const params = new URLSearchParams(url.slice(qIdx + 1));
  const mode = params.get('mode');
  if (mode === 'isr' || mode === 'ssr' || mode === 'ssg') {
    return mode;
  }
  return undefined;
}

function setHeaderOnce(res: ServerResponse, name: string, value: string): void {
  if (res.headersSent) return;
  if (!res.getHeader(name)) {
    res.setHeader(name, value);
  }
}

/**
 * 构造 cache key —— 以下三项决定同一响应能否被 HIT：
 *   1) method + pathname（基础）
 *   2) query 参数按字母序归一（`?b=2&a=1` 与 `?a=1&b=2` 命中同一条目，消除碎片化）
 *   3) 可选 variant hash（配置 runtime.experiments 后自动启用，也可显式覆盖）
 *
 * 不进 key 的字段（故意）：
 *   - Accept-Language：由站点层 `/zh/x` vs `/x` URL 路由处理
 *   - Accept-Encoding：captureAndStore 已剥离 content-encoding，replay 时下游 compression 重协商
 *   - Cookie（除 variant cookie）：含 Set-Cookie 的响应已在 captureAndStore 路径拒绝入缓存
 */
function buildCacheKey(
  method: string,
  url: string,
  req: IncomingMessage,
  ctx: HandleContext
): string {
  const [pathname, rawQuery] = splitUrl(url);
  const normalized = normalizeQuery(rawQuery);
  let key = `${ctx.cacheKeyPrefix}${method}:${pathname}`;
  if (normalized) key += `?${normalized}`;
  // host 维度在 variant 之前 —— 隔离后缀统一以 `|` 开头，invalidateLocal 按 `${k}|` 前缀全清
  if (ctx.hostIsolation) {
    key += `|h=${String(req.headers.host || '').toLowerCase()}`;
  }
  if (ctx.variantIsolation) {
    const digest = extractVariantDigest(req, ctx.variantCookieName);
    if (digest) key += `|v=${digest}`;
  }
  return key;
}

function splitUrl(url: string): [string, string] {
  const i = url.indexOf('?');
  return i === -1 ? [url, ''] : [url.slice(0, i), url.slice(i + 1)];
}

function normalizeQuery(query: string): string {
  if (!query) return '';
  const params = new URLSearchParams(query);
  const pairs: Array<[string, string]> = [];
  for (const [k, v] of params) pairs.push([k, v]);
  if (pairs.length === 0) return '';
  pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

/**
 * 变体 digest —— ISR cache key 隔离 A/B 桶的依据。
 *
 * 数据源：RequestContext.experiments —— ABVariantMiddleware 已经基于
 * anonId + 实验配置确定性算出 `{ 'hero-style': 'bold', ... }`。
 * digest 算法把 sorted key=value 列表做 fnv1a，保证：
 *   - 同 (anonId, 实验配置) → 同 digest → cache HIT
 *   - 跨变体 → 不同 digest → 不同 cache entry，互不串货
 *
 * 回退路径：cookieName 参数保留是为兼容老的 cookie 直接编码模式（业务侧自己写
 * variant cookie 不走 engine middleware 的场景）。没人会走那条 path 时，正常的
 * ABVariantMiddleware 已经写好了 ctx.experiments，这里直接 hash 即可。
 */
function extractVariantDigest(req: IncomingMessage, cookieName: string): string | null {
  // 优先读 RequestContext.experiments（engine ABVariantMiddleware 写入的 SST）
  const ctx = getRequestContext();
  const exps = ctx?.experiments;
  if (exps && Object.keys(exps).length > 0) {
    const sortedKeys = Object.keys(exps).sort();
    const blob = sortedKeys.map(k => `${k}=${exps[k]}`).join('|');
    return fnv1a32Base36(blob);
  }
  // 老路径：cookie 直接编码变体（业务侧自己写 ab cookie 时兜底）
  const value = readCookie(req, cookieName);
  return value ? fnv1a32Base36(value) : null;
}

function hasSetCookie(headers: Record<string, string | number | string[]>): boolean {
  const sc = headers['set-cookie'] ?? headers['Set-Cookie'];
  if (!sc) return false;
  if (Array.isArray(sc)) return sc.length > 0;
  return String(sc).length > 0;
}

/**
 * 从已捕获的响应 headers 里**就地**剥掉 bootstrap anon Set-Cookie。
 *
 * 只剥 `anon=...` 那一条；其余 Set-Cookie（业务真正的 session / CSRF token）原样保留，
 * 后续 hasSetCookie 检查会照常把整个响应拒之于缓存外。
 *
 * 实现细节：
 *   - Set-Cookie 在 Node http 里可能是 string 或 string[]，要兼容两种形态
 *   - 大小写两个 key（'set-cookie' / 'Set-Cookie'）都要处理
 *   - 剥完只剩一条时降级为 string；剥光后整个 key 删掉
 */
function stripBootstrapAnonCookie(headers: Record<string, string | number | string[]>): void {
  const anonPrefix = `${ANON_COOKIE_NAME}=`;
  const isAnonCookie = (raw: string): boolean => raw.startsWith(anonPrefix);

  for (const key of ['set-cookie', 'Set-Cookie']) {
    const raw = headers[key];
    if (raw === undefined) continue;

    if (Array.isArray(raw)) {
      const kept = raw.filter(v => !isAnonCookie(String(v)));
      if (kept.length === 0) delete headers[key];
      else if (kept.length === 1) headers[key] = kept[0];
      else headers[key] = kept;
    } else if (typeof raw === 'string' && isAnonCookie(raw)) {
      delete headers[key];
    }
  }
}

/**
 * 带超时的异步读：超时返回 undefined（按 cache miss 处理），不抛错。
 * 原始 promise 的后续 resolve/reject 不会再影响流程。
 *
 * `onTimeout` 回调仅在 “timer 真触发，原 promise 还没 resolve” 时调用一次 ——
 * 让上层把 “伪 miss”（L2 抖动）和 “真 miss”（数据没缓存）区分开计 metric。
 * 原 promise 自身 resolve(undefined) / reject 不算超时，不触发回调。
 */
function raceWithTimeout<T>(
  p: Promise<T>,
  ms: number,
  onTimeout?: () => void
): Promise<T | undefined> {
  if (!(ms > 0)) return p as Promise<T | undefined>;
  return new Promise<T | undefined>(resolve => {
    let settled = false;
    const settle = (value: T | undefined): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      try {
        onTimeout?.();
      } catch {
        /* metric 回调异常不能影响请求路径 */
      }
      settle(undefined);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    p.then(
      value => {
        clearTimeout(timer);
        settle(value);
      },
      () => {
        clearTimeout(timer);
        settle(undefined);
      }
    );
  });
}

/** Split directive lists only outside quoted strings (RFC 9111 section 5.2). */
function parseCacheDirectives(
  header: string | string[] | undefined
): Map<string, (string | undefined)[]> {
  const directives = new Map<string, (string | undefined)[]>();
  const input = Array.isArray(header) ? header.join(',') : header || '';
  let start = 0;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i <= input.length; i++) {
    const char = input[i];
    // EOF must flush even an unterminated quoted value ending in an escape.
    if (i < input.length) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (quoted && char === '\\') {
        escaped = true;
        continue;
      }
      if (char === '"') quoted = !quoted;
    }
    if (i !== input.length && (char !== ',' || quoted)) continue;
    const part = input.slice(start, i).trim();
    start = i + 1;
    const match = part.match(/^([!#$%&'*+.^_`|~0-9a-z-]+)(?:\s*=\s*(.*))?$/i);
    if (!match) continue;
    const name = match[1].toLowerCase();
    let value = match[2];
    if (value?.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\(.)/g, '$1');
    }
    const values = directives.get(name) || [];
    values.push(value);
    directives.set(name, values);
  }
  return directives;
}

function hasPrivateRequest(
  req: IncomingMessage,
  variantCookieName: string,
  i18n: I18nConfig | undefined,
  logicalPath: string
): boolean {
  if (req.headers.authorization || req.headers.range) return true;
  const cookies = parseCookieHeader(getCookieHeader(req));
  const ignoreLocalePreference =
    i18n &&
    isSupportedLocalePreference(cookies[LOCALE_PREFERENCE_COOKIE_NAME], i18n) &&
    parseLocale(logicalPath, i18n).hasPrefix &&
    // The request adapter normalizes dot segments and backslashes before rendering.
    URL.parse(`http://localhost${logicalPath}`)?.pathname === logicalPath;
  return Object.keys(cookies).some(
    name =>
      name !== ANON_COOKIE_NAME &&
      name !== variantCookieName &&
      !(name === LOCALE_PREFERENCE_COOKIE_NAME && ignoreLocalePreference)
  );
}

function hasPrivateResponse(headers: Record<string, string | number | string[]>): boolean {
  const control = String(headers['cache-control'] || '').toLowerCase();
  if (/(?:^|,)\s*(?:private|no-store|no-cache)(?:\s*(?:=|,|$))/.test(control)) return true;
  if (/(?:^|,)\s*(?:s-maxage|max-age)\s*=\s*"?0"?(?:\s*(?:,|$))/.test(control)) return true;
  const vary = String(headers.vary || '')
    .toLowerCase()
    .split(',')
    .map(v => v.trim())
    .filter(Boolean);
  return vary.some(name => name !== 'accept-encoding');
}

function refreshHeaders(req: IncomingMessage, ctx: HandleContext): Record<string, string> {
  const headers: Record<string, string> = {
    host: req.headers.host || 'localhost',
    'x-isr-internal-token': ctx.internalToken,
  };
  for (const name of ['cookie', 'accept', 'accept-language', 'x-forwarded-proto']) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  return headers;
}
