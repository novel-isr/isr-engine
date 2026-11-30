import { resolveImageOptions } from './resolveImageOptions';
import type { ISRConfig } from '@/types';
import { assertDistinctHtmlRouteIdentities } from '../utils/htmlPathname';
import { resolveCacheDurations } from '../utils/cacheDuration';
import { validateRequestLimits } from '../server/requestLimits';
import { resolveFrameOrigins } from './resolveFrameOrigins';

/**
 * Engine-owned config normalization.
 *
 * User config should describe product/deployment intent. Operational defaults such as
 * "use in-process ISR cache when no Redis connection is available" belong here, not in
 * each application's ssr.config.ts.
 */
export function normalizeEngineConfig(config: ISRConfig): ISRConfig {
  const legacy = config as ISRConfig & {
    cache?: unknown;
    isr?: unknown;
    seo?: unknown;
  };
  if ('cache' in legacy || 'isr' in legacy || 'seo' in legacy) {
    throw new Error('ssr.config.ts 不再支持 cache/isr/seo 顶层旧字段');
  }
  if (!isRenderMode(config.renderMode)) {
    throw new Error("ssr.config.ts 必须显式声明 renderMode: 'isr' | 'ssr' | 'ssg'");
  }
  resolveCacheDurations(config.revalidate);
  if (!isRecord(config.routes)) {
    throw new Error('ssr.config.ts 必须显式声明 routes 对象');
  }
  validateRoutes(config.routes, config.revalidate);
  assertDistinctHtmlRouteIdentities(Object.keys(config.routes), { allowPatterns: true });
  if (!isRecord(config.runtime)) {
    throw new Error('ssr.config.ts 必须显式声明 runtime 对象');
  }
  resolveImageOptions(config.runtime.images);
  requireOwnProperties(
    config.runtime,
    ['site', 'services', 'redis', 'experiments', 'i18n', 'seo', 'telemetry'],
    'runtime'
  );
  if (!isRecord(config.runtime.services)) {
    throw new Error('ssr.config.ts 必须显式声明 runtime.services 对象');
  }
  requireOwnProperties(config.runtime.services, ['api', 'telemetry'], 'runtime.services');
  if (config.runtime.redis !== undefined) {
    requireOwnProperties(
      config.runtime.redis as unknown as Record<string, unknown>,
      ['url', 'host', 'port', 'password', 'keyPrefix', 'invalidationChannel'],
      'runtime.redis'
    );
  }
  if (!isRecord(config.server)) {
    throw new Error('ssr.config.ts 必须显式声明 server 对象');
  }
  validateRequestLimits(config.server.requestLimits);
  resolveFrameOrigins(config.server.frameOrigins);
  if (!isRecord(config.ssg)) {
    throw new Error('ssr.config.ts 必须显式声明 ssg 对象');
  }
  if (!Array.isArray(config.ssg.routes) && typeof config.ssg.routes !== 'function')
    throw new TypeError('ssr.config.ts ssg.routes must be an array or a route discovery function');
  if (Array.isArray(config.ssg.routes)) assertDistinctHtmlRouteIdentities(config.ssg.routes);
  if (
    config.ssg.experimentIndependent !== undefined &&
    typeof config.ssg.experimentIndependent !== 'boolean'
  )
    throw new TypeError('ssr.config.ts ssg.experimentIndependent must be a boolean');

  return {
    ...config,
    renderMode: config.renderMode,
    revalidate: config.revalidate,
  };
}

function isRenderMode(value: unknown): value is ISRConfig['renderMode'] {
  return value === 'isr' || value === 'ssr' || value === 'ssg';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRoutes(routes: Record<string, unknown>, defaultTtl: number): void {
  for (const [pattern, rule] of Object.entries(routes)) {
    if (typeof rule === 'string') {
      if (!isRenderMode(rule)) {
        throw new Error(`ssr.config.ts routes.${pattern} 必须是 'isr' | 'ssr' | 'ssg'`);
      }
      continue;
    }
    if (!isRecord(rule)) {
      throw new Error(`ssr.config.ts routes.${pattern} 必须是字符串或 RouteRuleObject`);
    }
    requireOwnProperties(rule, ['mode', 'ttl', 'staleWhileRevalidate'], `routes.${pattern}`);
    if (!isRenderMode(rule.mode)) {
      throw new Error(`ssr.config.ts routes.${pattern}.mode 必须是 'isr' | 'ssr' | 'ssg'`);
    }
    resolveCacheDurations(defaultTtl, rule, `routes.${pattern}`);
  }
}

function requireOwnProperties(
  value: Record<string, unknown>,
  keys: readonly string[],
  label: string
): void {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw new Error(`ssr.config.ts 必须显式声明 ${label}.${key}`);
    }
  }
}
