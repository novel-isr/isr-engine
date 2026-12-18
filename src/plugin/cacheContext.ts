import type { I18nConfig } from '@/runtime/i18n';
import type { CacheRenderLease } from '../cache/ResponseCacheBackend';
import type { LRUCache } from 'lru-cache';
import type { IsrCacheStore } from './isrCacheStore';
import type { IsrCacheMiddlewareOptions } from './cacheContracts';
import type { RoutingRules } from './cacheRouting';

export interface RenderSlot {
  promise: Promise<void>;
  resolve: () => void;
  replaceAfter?: number;
  retry?: boolean;
  busy?: boolean;
}

export interface HandleContext {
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

export interface StaticSeedDenial {
  statusCode: number;
  retryAfter?: string;
}
export type StaticSeedResult = true | StaticSeedDenial;
