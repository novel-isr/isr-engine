import { selectRouteRule } from '../engine/RenderMode';
import { assertCacheDuration, resolveCacheDurations } from '../utils/cacheDuration';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ISRConfig, RenderModeType, RouteRule } from '../types';
import { stripQuery } from '@/utils/isrPath';
import { stripRscClientReferenceCacheSuffix } from './devAssetRequestMiddleware';
import { readCookie } from '@/utils/cookie';
import { getRequestContext } from '@/context/RequestContext';
import { fnv1a32Base36 } from '@/utils/hash';
import type { HandleContext } from './cacheContext';

/** 路由匹配解析结果（对应一个请求的缓存策略） */
export interface ResolvedRouteRule {
  mode: RenderModeType;
  ttlSeconds: number;
  swrSeconds: number;
}

/** 路由规则的统一视图（兼容原始 ssr.config 与归一化后的 engine 配置） */
export interface RoutingRules {
  globalMode: RenderModeType;
  routes: Record<string, RouteRule>;
  defaultTtlSeconds: number;
}

/** 从 ISRConfig 提取路由规则 */
export function extractRoutingRules(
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
export function matchRouteRule(path: string, rules: RoutingRules): ResolvedRouteRule {
  const { routes, defaultTtlSeconds, globalMode } = rules;

  return parseRouteRule(selectRouteRule(path, routes) ?? globalMode, defaultTtlSeconds);
}

export function isCacheableMode(mode: RenderModeType): boolean {
  return mode === 'isr' || mode === 'ssg';
}

export function isBypassPath(url: string): boolean {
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
export function parseModeOverride(url: string): RenderModeType | undefined {
  const qIdx = url.indexOf('?');
  if (qIdx === -1) return undefined;
  const params = new URLSearchParams(url.slice(qIdx + 1));
  const mode = params.get('mode');
  if (mode === 'isr' || mode === 'ssr' || mode === 'ssg') {
    return mode;
  }
  return undefined;
}

export function setHeaderOnce(res: ServerResponse, name: string, value: string): void {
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
export function buildCacheKey(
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
