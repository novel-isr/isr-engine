import type { IsrCacheStore, IsrCachedEntry } from './isrCacheStore';
import type { Connect } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RevalidateTarget } from '@/rsc/revalidate';
import type { ContentPublication } from '@/defaults/runtime/contentRevalidation';
/** 单条缓存条目 —— 与 IsrCacheStore 对齐 */
type CachedEntry = IsrCachedEntry;

/** STALE 响应头的原因枚举 —— 让 SRE 区分 “正常 SWR” vs “bg 失败” vs “bg 进行中” */
export type StaleReason = 'swr-fresh' | 'swr-bg-pending' | 'swr-bg-failed-recent';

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
