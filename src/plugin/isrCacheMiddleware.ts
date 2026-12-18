import { randomBytes } from 'node:crypto';
import { LRUCache } from 'lru-cache';
import { createMemoryCacheStore, type IsrCacheStore } from './isrCacheStore';
import { sendPrometheusMetrics } from '../metrics/PromMetrics';
import type { Plugin, Connect } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ISRConfig } from '../types';
import { Logger } from '../logger/Logger';
import { stripQuery } from '@/utils/isrPath';
import { loadConfig } from '../config/loadConfig';
import {
  bindRuntimeOpsConfig,
  createOpsAuthMiddleware,
  getOpsRequestLimiter,
  resolveOpsConfig,
} from '@/server/opsConfig';
import { createAutoCacheStore } from '@/cache/createAutoCacheStore';
import { RedisInvalidationBus } from '@/cache/RedisInvalidationBus';
import { hasRuntimeRedisConnection, resolveRuntimeRedisConfig } from '@/config/resolveRuntimeRedis';
import type {
  IsrCacheMiddlewareOptions,
  IsrCacheHandler,
  IsrCacheInspectionEntry,
  IsrCacheInspectionInvalidation,
} from './cacheContracts';
import { connectInvalidation } from './cacheInvalidation';
import { type RoutingRules, extractRoutingRules, setHeaderOnce } from './cacheRouting';
import { handleRequest } from './cacheRequest';
import type { RenderSlot, HandleContext, StaticSeedResult } from './cacheContext';
export type * from './cacheContracts';
const logger = Logger.getInstance();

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
/** bg revalidate 失败时间戳的 LRU 上限 —— 防止失败大量唯一 key 导致内存泄漏 */
const BG_FAILURE_TRACK_MAX = 1000;
/** prefetch 冷却时间戳的 LRU 上限 —— 防止动态路径唯一值暴增导致内存泄漏 */
const PREFETCH_COOLDOWN_TRACK_MAX = 1000;
/**
 * Engine 内部 cache key 格式版本。仅 engine 自身在 isrCachedEntry 序列化结构变化时 bump。
 * 用户层 namespace 用 cacheNamespace / ISR_CACHE_NAMESPACE 控制（独立维度）。
 */
const ENGINE_CACHE_KEY_VERSION = 'e3';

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
  const { state, invalidationLog, unregisterInvalidator, unsubscribeBus } = connectInvalidation(
    cache,
    options,
    config,
    cacheNamespace,
    cacheKeyPrefix
  );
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
