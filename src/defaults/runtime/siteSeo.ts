import { trimTrailingSlashes } from '../../utils/trimTrailingSlashes';
import type { PageSeoMeta } from './seo-runtime';
import type { RuntimeSeoConfig } from '../../types';
import {
  MARK_METADATA_DEGRADED,
  type AdminSeoFallbackEntry,
  type CreateAdminSeoLoaderOptions,
  type SeoLocalEntry,
} from './siteHookContracts';
import { fetchMetadataJson, resolveAdminUrl, isRecord } from './siteMetadata';

interface CompiledSeoPattern {
  re: RegExp;
  paramNames: string[];
}

export interface SeoRouteRequest {
  pathname: string;
  locale: string;
  params: Record<string, string>;
}

export type CompiledRoute = CompiledSeoPattern &
  (
    | { staticMeta: PageSeoMeta }
    | { resolver: (request: SeoRouteRequest) => Promise<PageSeoMeta | null> | PageSeoMeta | null }
  );

function escapeSeoPatternLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Both SEO entry points recognize named parameters and a terminal /* before escaping literals. */
export function compileSeoPattern(pattern: string, captureWildcard = false): CompiledSeoPattern {
  const paramNames: string[] = [];
  const wildcard = pattern.endsWith('/*');
  const base = wildcard ? pattern.slice(0, -2) : pattern;
  let cursor = 0;
  let source = '';
  for (const match of base.matchAll(/:(\w+)/g)) {
    source += escapeSeoPatternLiteral(base.slice(cursor, match.index)) + '([^/]+)';
    paramNames.push(match[1]);
    cursor = match.index + match[0].length;
  }
  source += escapeSeoPatternLiteral(base.slice(cursor));

  if (wildcard) {
    if (captureWildcard) paramNames.push('wildcard');
    source += captureWildcard ? '(?:/(.*))?' : '(?:/.*)?';
  }
  return { re: new RegExp(`^${source}$`), paramNames };
}

export function createAdminSeoLoader(
  options: CreateAdminSeoLoaderOptions = {}
): SeoLocalEntry['load'] {
  const endpoint = options.endpoint ?? '/api/seo?path={pathname}';
  const fallbacks = new Map<string, AdminSeoFallbackEntry>();
  for (const entry of options.fallbackEntries ?? []) {
    const key = seoFallbackKey(normalizePathname(entry.path), entry.locale);
    if (!fallbacks.has(key)) fallbacks.set(key, entry);
  }
  // 编译一次 + 缓存。N 个 resolver 在每个请求里只是 N 次正则 test，cost 可忽略。
  const compiledResolvers = (options.dynamicResolvers ?? []).map(resolver => ({
    ...compileSeoPattern(resolver.pattern, true),
    resolver,
  }));

  return async (params, ctx) => {
    const pathname = normalizePathname(params.pathname || '/');

    // 1. admin endpoint —— 运营在 dashboard 给具体 path 配过的覆盖优先级最高
    const remoteUrl = resolveAdminUrl(endpoint, { ...params, pathname }, ctx);
    const remote = remoteUrl
      ? await fetchMetadataJson(remoteUrl, options.timeoutMs, ctx[MARK_METADATA_DEGRADED])
      : null;
    const remoteMeta = extractSeoMetaOrNull(remote);
    if (remoteMeta) return remoteMeta;

    // 2. dynamic resolvers —— 参数化路径的请求期数据驱动
    if (compiledResolvers.length > 0) {
      for (const compiled of compiledResolvers) {
        const m = pathname.match(compiled.re);
        if (!m) continue;
        const resolverParams: Record<string, string> = {};
        compiled.paramNames.forEach((name, i) => {
          resolverParams[name] = m[i + 1] ?? '';
        });
        try {
          const result = await compiled.resolver.resolve({
            pathname,
            params: resolverParams,
            locale: typeof params.locale === 'string' ? params.locale : undefined,
            services: ctx.services,
          });
          if (result) return result as PageSeoMeta;
        } catch (err) {
          ctx[MARK_METADATA_DEGRADED]?.();
          // resolver 抛错不阻塞渲染：业务异常时把 SEO 当 null 处理
          console.warn('[seo] dynamic resolver threw, falling through to fallback', err);
        }
        // 同 pattern 没命中数据就继续找下一个 resolver / fallback；不退出。
        // 例：/books/:id 解析失败时，可能匹配了更宽的 /:scope/:id resolver 兜底。
      }
    }

    // 3. fallbackLocal —— build 期冻结的兜底
    const fallback =
      fallbacks.get(seoFallbackKey(pathname, params.locale)) ??
      fallbacks.get(seoFallbackKey(pathname));
    if (!fallback) return null;
    const meta = { ...fallback } as Record<string, unknown>;
    delete meta.path;
    delete meta.locale;
    delete meta.group;
    return meta as PageSeoMeta;
  };
}

/**
 * 逐层剥 envelope —— admin 在不同分支返回三种 shape：
 *   - flat：`{ title, description, ... }`（admin no-locale fast path）
 *   - 单层：`{ data: { title, ... } }`（旧版本）
 *   - 双层：`{ status, code, data: { data: { title, ... }, version } }`
 *     （api-envelope plugin 包了一层，resolvePublic 自己又是 `{ data, version }`，
 *      所以 locale-aware 路径会双层 wrap）
 *
 * 停止条件：候选对象有 `title` / `description`（SEO 形状），或没有 `data` 字段可剥。
 */
function extractSeoMetaOrNull(data: unknown): PageSeoMeta | null {
  let candidate: unknown = data;
  for (let i = 0; i < 4; i++) {
    if (!isRecord(candidate)) return null;
    if ('title' in candidate || 'description' in candidate) break;
    if ('data' in candidate) {
      candidate = candidate.data;
      continue;
    }
    return null;
  }
  if (!isRecord(candidate)) return null;
  return candidate as PageSeoMeta;
}

export function normalizeAdminSeoFallbackEntries(
  entries: NonNullable<RuntimeSeoConfig['fallbackLocal']> = []
): readonly AdminSeoFallbackEntry[] {
  return entries.filter(
    entry => typeof entry.path === 'string'
  ) as unknown as readonly AdminSeoFallbackEntry[];
}

function normalizePathname(pathname: string): string {
  if (pathname === '/') return '/';
  return trimTrailingSlashes(pathname) || '/';
}

function seoFallbackKey(pathname: string, locale?: string): string {
  return JSON.stringify([typeof locale === 'string' ? locale.toLowerCase() : undefined, pathname]);
}
