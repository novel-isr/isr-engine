/**
 * defineSiteHooks —— 高阶 FaaS hooks 工厂（声明式配置 → 完整 ServerEntryHooks）
 *
 * 让用户的 src/entry.server.tsx 收紧到「只写请求期 hooks」。
 * 部署/平台配置（api/site/redis/experiments/i18n/seo/telemetry）放
 * ssr.config.ts 的 runtime 字段；entry.server.tsx 只保留 beforeRequest / onError。
 * 注：experiments 是 experimentation platform 的通用字段名，业务侧可理解为 A/B testing。
 * 内部固化：
 *   - i18n 字典缓存（createCachedFetcher: TTL/SWR/dedup/fallback）
 *   - SEO 路由表 pattern → resolver
 *   - locale 检测（cookie → Accept-Language → 默认）
 *   - i18n/seo 远端相对 endpoint 统一使用 runtime.services.api
 *   - 服务端渲染错误打印 + runtime.telemetry errors endpoint 上报
 *
 * beforeRequest 的边界：
 *   - 它在每次 HTTP/RSC 请求进入渲染前执行。
 *   - 返回值会合并进 RequestContext，Server Component 用 getRequestContext() 读取。
 *   - 适合放 userId / tenantId / requestSegment 这类请求现场字段。
 *   - 不适合放 Redis、SEO、i18n、A/B 定义、慢 API 或数据库查询。
 *   - A/B variant 由 runtime.experiments + engine middleware 注入，页面用 getVariant()。
 *
 * 用户态写法（商业项目推荐）：
 *   import { defineAdminSiteHooks } from 'isr-engine/site-hooks';
 *
 *   export default defineAdminSiteHooks({
 *     beforeRequest: req => ({
 *       userId: req.headers.get('x-user-id') ?? undefined,
 *       tenantId: req.headers.get('x-tenant-id') ?? 'public',
 *       requestSegment: req.headers.get('x-segment') ?? 'default',
 *     }),
 *   });
 */
import { trimTrailingSlashes } from '../../utils/trimTrailingSlashes';
import { contentPathname, RSC_URL_POSTFIX } from '../../utils/isrPath';
import { snapshotFlightIntl } from './flight-intl';
import { createCachedFetcher } from './createCachedFetcher';
import { registerContentInvalidator } from './contentRevalidation';
import { MetadataHttpError, requestMetadataJson, resolveMetadataUrl } from './metadataTransport';
import type { IntlPayload, PageSeoMeta } from './seo-runtime';
import type {
  DynamicSeoResolver,
  ISRConfig,
  LanguageCatalogEntry,
  RuntimeI18nConfig,
  RuntimeSeoConfig,
  RuntimeSeoFallbackEntry,
} from '../../types';
import { readCookie } from '../../utils/cookie';
import {
  negotiateLocale,
  parseLocale,
  resolveI18nConfig,
  type I18nConfig,
} from '../../runtime/i18n';
import { readLocalePreference } from '../../runtime/localePreference';
import { markUncacheable } from '../../context/CacheTagContext';

export { getCookieHeader, parseCookieHeader, readCookie } from '../../utils/cookie';

export type SiteRuntimeConfig = ISRConfig['runtime'];

const CONTENT_INVALIDATOR = Symbol('contentInvalidator');
const MARK_METADATA_DEGRADED = Symbol('markMetadataDegraded');

export interface SiteRuntimeContext {
  runtime: SiteRuntimeConfig;
  services: RuntimeServices;
  telemetry?: string;
  site?: string;
  [MARK_METADATA_DEGRADED]?: () => void;
}

export interface RuntimeServices {
  api?: string;
  telemetry?: string;
}

function createEmptyRuntimeConfig(): SiteRuntimeConfig {
  return {
    site: undefined,
    services: { api: undefined, telemetry: undefined },
    redis: undefined,
    experiments: {},
    i18n: undefined,
    seo: undefined,
    telemetry: false,
  };
}

export type RuntimeServiceBase = string | ((ctx: SiteRuntimeContext) => string | null | undefined);

export type IntlMessagesByLocale = Record<string, Record<string, unknown>>;

export interface CreateAdminIntlLoaderOptions {
  /** Supported routes, independent of which dictionaries are present in the local fallback. */
  locales?: readonly string[];
  /** 远端字典端点；相对路径会用 runtime.services.api 拼接 */
  endpoint?: string;
  /** 本地兜底字典，通常来自 ssr.config.ts runtime.i18n.fallbackLocal */
  fallbackMessages?: IntlMessagesByLocale;
  /** 远端和本地都无法命中时使用的 locale */
  defaultLocale?: string;
  /** 远端请求超时，默认 1200ms */
  timeoutMs?: number;
  /** 响应头 / dev inspector 里显示的远端来源名 */
  remoteSource?: string;
  /** 响应头 / dev inspector 里显示的 fallback 来源名 */
  fallbackSource?: string;
}

export interface AdminSeoFallbackEntry extends RuntimeSeoFallbackEntry {
  group?: string;
}

export interface CreateAdminSeoLoaderOptions {
  /** 远端 SEO 端点；支持 {pathname} 和路由 params 占位符 */
  endpoint?: string;
  /** 本地兜底 SEO 条目，通常来自 ssr.config.ts runtime.seo.fallbackLocal */
  fallbackEntries?: readonly AdminSeoFallbackEntry[];
  /** 远端请求超时，默认 1200ms */
  timeoutMs?: number;
  /**
   * 参数化路径解析器；admin endpoint 没命中时按 pattern 匹配
   * 调一个用户函数。让业务页面零 SEO 代码，所有动态 SEO 集中在 ssr.config.ts。
   */
  dynamicResolvers?: readonly DynamicSeoResolver[];
}

export interface DefineAdminSiteHooksOptions {
  i18n?: {
    compactFlight?: boolean;
    locales?: readonly string[];
    defaultLocale?: string;
    endpoint?: string;
    ttl?: number;
    prefixDefault?: boolean;
    detect?: IntlConfig['detect'];
    fallbackLocal?: IntlMessagesByLocale;
    timeoutMs?: number;
    remoteSource?: string;
    fallbackSource?: string;
  };
  seo?: {
    endpoint?: string;
    ttl?: number;
    fallbackLocal?: RuntimeSeoConfig['fallbackLocal'];
    timeoutMs?: number;
    /** 参数化路径的 SEO 解析器（参考 RuntimeSeoConfig.dynamicResolvers）。 */
    dynamicResolvers?: readonly DynamicSeoResolver[];
  };
  beforeRequest?: SiteHooksConfig['beforeRequest'];
  onError?: SiteHooksConfig['onError'];
  headExtras?: SiteHooksConfig['headExtras'];
}

export interface IntlConfig extends Partial<I18nConfig> {
  /** Use compact Flight transport for large string dictionaries. */
  compactFlight?: boolean;
  // ─── 翻译消息加载层（被 SEO/Header 等消费）─────────────────────
  /** 远程 endpoint；`{locale}` 占位符自动替换 */
  endpoint?: string;
  /** 远端响应适配器；支持 admin manifest / SaaS CMS 等非标准响应 */
  transform?: (
    data: unknown,
    locale: string
  ) => IntlPayload | null | undefined | Promise<IntlPayload | null | undefined>;
  /** 本地或自定义加载器；与 endpoint 互斥（优先级更高） */
  load?: (locale: string, ctx: SiteRuntimeContext) => Promise<IntlPayload | null>;
  /** locale 检测（默认：URL locale → cookie `locale` → Accept-Language → defaultLocale） */
  detect?: (req: Request) => string;
  /** 缓存 TTL 毫秒，默认 60_000 */
  ttl?: number;
}

/** 仅静态值，无远程拉取（PageSeoMeta 直接复用，无需扩展） */
export type SeoStaticEntry = PageSeoMeta;

export interface SeoRemoteEntry<T = unknown> {
  /** 远程 endpoint；`{paramName}` 占位符自动替换为路由捕获组 */
  endpoint: string;
  /** 把远程响应转成 PageSeoMeta */
  transform: (data: T, params: Record<string, string>) => PageSeoMeta | null;
  /** 缓存 TTL 毫秒，默认 300_000（5 分钟） */
  ttl?: number;
}

export interface SeoLocalEntry {
  /** 本地加载器：dynamic import / fs.readFile / 内存 Map 都可 */
  load: (
    params: Record<string, string>,
    ctx: SiteRuntimeContext
  ) => Promise<PageSeoMeta | null> | PageSeoMeta | null;
  /** 缓存 TTL 毫秒，默认 300_000 */
  ttl?: number;
}

export type SeoEntry = SeoStaticEntry | SeoRemoteEntry | SeoLocalEntry;

interface ServerErrorContext {
  traceId: string;
  locale?: string;
  responseStatus?: number;
  clientIp?: string;
}

export interface SiteHooksConfig {
  /** Server-only opt-in. Authenticate the serialized report before sending client details. */
  serverErrorHeaders?: (body: string) => Record<string, string>;
  /** i18n 配置 */
  intl?: IntlConfig;
  /** SEO 路由表：path pattern（支持 `:param`）→ 静态 meta 或 remote loader */
  seo?: Record<string, SeoEntry | (() => Promise<PageSeoMeta | null> | PageSeoMeta | null)>;
  /**
   * 错误回调。平台默认会先执行 console + runtime.telemetry errors endpoint 上报；
   * 自定义 onError 作为业务补充回调追加执行，不会关闭平台默认上报。
   */
  onError?: (err: unknown, req: Request, ctx: ServerErrorContext) => void | Promise<void>;
  /**
   * 请求级 ctx 扩展（除 engine 基线字段 + locale 之外的业务字段）。
   *
   * 典型用途：userId、tenantId、requestSegment、审计字段。
   * 返回值会合并进 RequestContext；Server Component 使用
   * `getRequestContext()` 读取，Client Component 需要由 Server Component
   * 作为 props 传入。
   *
   * 注意：
   *   - 这里处在首屏关键路径上，应只做 header/cookie 解析。
   *   - 不要在这里查数据库或慢 API。
   *   - 不要在这里解析 A/B cookie；页面用 `getVariant()`。
   */
  beforeRequest?: (req: Request) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /**
   * 注入到 `<head>` 末尾（`</head>` 之前）的 raw HTML 字符串。
   *
   * 通过 SSR HTML stream transformer 注入，**完全脱离 React 树** —— 不进 client RSC
   * payload，不触发 React 19 + plugin-rsc 的 head children mismatch hydration 错误。
   *
   * 典型用途：
   *   - 主题 init inline blocking script（避免 FOUC，next-themes 同款）
   *   - GA / GTM snippet
   *   - A/B variant flag injection
   *   - CSP nonce / preload hints
   *
   * 业务侧返回完整的标签 HTML（含 `<script>` / `<style>` / `<meta>` 外壳）。返回
   * 空字符串 / undefined 时跳过注入。
   *
   * ctx.nonce：当前请求的 CSP nonce（engine 自动注入）。业务侧的 inline `<script>`
   * 必须带上 nonce 属性，否则被 nonce-based CSP 阻断：
   *
   * ```ts
   * import { THEME_INIT_SCRIPT } from '@app/ui/theme-utils';
   *
   * defineAdminSiteHooks({
   *   headExtras: ({ nonce }) =>
   *     `<script${nonce ? ` nonce="${nonce}"` : ''}>${THEME_INIT_SCRIPT}</script>`,
   * });
   * ```
   */
  headExtras?: (ctx: { nonce?: string }) => string | undefined;
}

interface CompiledSeoPattern {
  re: RegExp;
  paramNames: string[];
}

interface SeoRouteRequest {
  pathname: string;
  locale: string;
  params: Record<string, string>;
}

type CompiledRoute = CompiledSeoPattern &
  (
    | { staticMeta: PageSeoMeta }
    | { resolver: (request: SeoRouteRequest) => Promise<PageSeoMeta | null> | PageSeoMeta | null }
  );

function escapeSeoPatternLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Both SEO entry points recognize named parameters and a terminal /* before escaping literals. */
function compileSeoPattern(pattern: string, captureWildcard = false): CompiledSeoPattern {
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

function fillTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(vars[k] ?? ''));
}

export function createAdminIntlLoader(
  options: CreateAdminIntlLoaderOptions = {}
): NonNullable<IntlConfig['load']> {
  const endpoint = options.endpoint ?? '/api/i18n/{locale}/manifest';
  const fallbackMessages = options.fallbackMessages ?? {};
  const defaultLocale = options.defaultLocale;
  const supportedLocales = options.locales ?? Object.keys(fallbackMessages);

  return async (locale, ctx) => {
    const normalizedLocale =
      supportedLocales.length && defaultLocale
        ? (matchConfiguredLocale(locale, supportedLocales) ?? defaultLocale)
        : locale;
    const remoteUrl = resolveAdminUrl(endpoint, { locale: normalizedLocale }, ctx);
    const markDegraded = ctx[MARK_METADATA_DEGRADED];
    const remoteMessages = remoteUrl
      ? extractIntlMessagesOrNull(
          await fetchMetadataJson(remoteUrl, options.timeoutMs, markDegraded),
          options.endpoint ? markDegraded : undefined
        )
      : null;
    const localMessages =
      fallbackMessages[normalizedLocale] ??
      (defaultLocale ? fallbackMessages[defaultLocale] : undefined) ??
      {};
    const messages = remoteMessages ?? normalizeMessages(localMessages);

    return {
      locale: normalizedLocale,
      messages,
      direction: rtlOf(normalizedLocale),
      source: remoteMessages
        ? (options.remoteSource ?? 'remote')
        : (options.fallbackSource ?? 'local-fallback'),
    };
  };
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

export function defineAdminSiteHooks(options: DefineAdminSiteHooksOptions = {}): ServerHooksOutput {
  return createAdminSiteHooks(options, createEmptyRuntimeConfig());
}

function createAdminSeoEntry(
  seo: NonNullable<DefineAdminSiteHooksOptions['seo']>,
  runtimeSeo: Partial<RuntimeSeoConfig>
): SeoLocalEntry {
  return {
    load: createAdminSeoLoader({
      endpoint: seo.endpoint ?? runtimeSeo.endpoint,
      fallbackEntries: normalizeAdminSeoFallbackEntries(
        seo.fallbackLocal ?? runtimeSeo.fallbackLocal
      ),
      timeoutMs: seo.timeoutMs ?? runtimeSeo.timeoutMs,
      dynamicResolvers: seo.dynamicResolvers ?? runtimeSeo.dynamicResolvers,
    }),
    ttl: seo.ttl ?? runtimeSeo.ttl ?? 60_000,
  };
}

function createAdminSiteHooks(
  options: DefineAdminSiteHooksOptions,
  runtime: SiteRuntimeConfig
): ServerHooksOutput {
  const runtimeI18n: Partial<RuntimeI18nConfig> = runtime.i18n ?? {};
  const runtimeSeo: Partial<RuntimeSeoConfig> = runtime.seo ?? {};
  const i18n = options.i18n ?? {};
  const seo = options.seo ?? {};
  const fallbackMessages = i18n.fallbackLocal ?? runtimeI18n.fallbackLocal ?? {};
  const locales =
    i18n.locales ??
    runtimeI18n.locales ??
    (Object.keys(fallbackMessages).length > 0 ? Object.keys(fallbackMessages) : ['en']);
  const defaultLocale = i18n.defaultLocale ?? runtimeI18n.defaultLocale ?? locales[0] ?? 'en';

  const output = createSiteHooks(
    {
      beforeRequest: options.beforeRequest,
      onError: options.onError,
      headExtras: options.headExtras,
      intl: {
        locales,
        defaultLocale,
        prefixDefault: i18n.prefixDefault ?? runtimeI18n.prefixDefault,
        detect: i18n.detect,
        compactFlight: i18n.compactFlight ?? runtimeI18n.compactFlight,
        load: createAdminIntlLoader({
          locales,
          endpoint: i18n.endpoint ?? runtimeI18n.endpoint,
          fallbackMessages,
          defaultLocale,
          timeoutMs: i18n.timeoutMs ?? runtimeI18n.timeoutMs,
          remoteSource: i18n.remoteSource ?? runtimeI18n.remoteSource,
          fallbackSource: i18n.fallbackSource ?? runtimeI18n.fallbackSource,
        }),
        ttl: i18n.ttl ?? runtimeI18n.ttl ?? 60_000,
      },
      seo: {
        '/*': createAdminSeoEntry(seo, runtimeSeo),
      },
    },
    runtime
  );
  Object.defineProperty(output, '__configureRuntime', {
    enumerable: false,
    configurable: true,
    value: (nextRuntime: SiteRuntimeConfig) => createAdminSiteHooks(options, nextRuntime),
  });
  return output;
}

export interface ServerHooksOutput {
  /** site URL —— SEO 注入时把 image/canonical 等相对路径解析为绝对 URL */
  siteBaseUrl?: string;
  /** 浏览器可访问的 API base —— 注入到 csr-shell 的 window.__API_BASE__ */
  apiBaseUrl?: string;
  /**
   * 原始 intl 配置（用户在 defineSiteHooks 里写的那份），透传出来给 app.tsx 的 parseLocale 用
   * —— 让 i18n 配置只声明一次，不需要单独 i18n.config.ts
   */
  intl?: IntlConfig;
  beforeRequest: (
    req: Request,
    engineCtx: { traceId: string; startedAt: number }
  ) => Promise<Record<string, unknown>>;
  loadIntl: (req: Request) => Promise<IntlPayload | null>;
  loadLanguageCatalog?: () => Promise<readonly LanguageCatalogEntry[]>;
  loadSeoMeta: (req: Request) => Promise<PageSeoMeta | null>;
  onError: (err: unknown, req: Request, ctx: ServerErrorContext) => void | Promise<void>;
  /** 注入 `<head>` 末尾的 raw HTML —— 详见 SiteHooksConfig.headExtras 注释 */
  headExtras?: (ctx: { nonce?: string }) => string | undefined;
  __configureRuntime?: (runtime: SiteRuntimeConfig) => ServerHooksOutput;
}

export function defineSiteHooks(config: SiteHooksConfig): ServerHooksOutput {
  return createSiteHooks(config, createEmptyRuntimeConfig());
}

export function applyRuntimeToServerHooks<T extends object>(
  hooks: T,
  runtime: SiteRuntimeConfig
): T & Pick<ServerHooksOutput, 'loadLanguageCatalog'> {
  const maybeRuntimeAware = hooks as T & {
    __configureRuntime?: (runtime: SiteRuntimeConfig) => T;
  };
  if (typeof maybeRuntimeAware.__configureRuntime === 'function') {
    return maybeRuntimeAware.__configureRuntime(runtime);
  }
  const baseHooks = hooks as T & {
    siteBaseUrl?: string;
    apiBaseUrl?: string;
    intl?: unknown;
    loadIntl?: unknown;
    loadLanguageCatalog?: ServerHooksOutput['loadLanguageCatalog'];
    loadSeoMeta?: unknown;
    beforeRequest?: SiteHooksConfig['beforeRequest'];
    onError?: SiteHooksConfig['onError'];
  };
  const services = resolveRuntimeServices(runtime);
  const siteBaseUrl = baseHooks.siteBaseUrl ?? runtime.site;
  const apiBaseUrl = baseHooks.apiBaseUrl ?? services.api;
  const hasUserContentHooks =
    !!baseHooks.intl ||
    typeof baseHooks.loadIntl === 'function' ||
    typeof baseHooks.loadSeoMeta === 'function';

  if (!hasUserContentHooks && hasRuntimeContentConfig(runtime)) {
    const runtimeHooks = createAdminSiteHooks(
      {
        beforeRequest: baseHooks.beforeRequest,
        onError: baseHooks.onError,
      },
      runtime
    );
    return {
      ...hooks,
      siteBaseUrl,
      apiBaseUrl,
      intl: runtimeHooks.intl,
      beforeRequest: runtimeHooks.beforeRequest,
      loadIntl: runtimeHooks.loadIntl,
      loadLanguageCatalog: runtimeHooks.loadLanguageCatalog,
      loadSeoMeta: runtimeHooks.loadSeoMeta,
      onError: runtimeHooks.onError,
    } as T;
  }

  // A dynamic SEO table on its own does not opt a plain server entry into the admin i18n
  // loader or wrap its beforeRequest callback.
  const runtimeSeo = runtime.seo;
  const runtimeSeoHook =
    !hasUserContentHooks && runtimeSeo?.dynamicResolvers?.length
      ? createSiteHooks(
          { intl: runtime.i18n, seo: { '/*': createAdminSeoEntry({}, runtimeSeo) } },
          runtime
        ).loadSeoMeta
      : undefined;
  return {
    ...hooks,
    siteBaseUrl,
    apiBaseUrl,
    loadLanguageCatalog:
      baseHooks.loadLanguageCatalog ?? createLanguageCatalog(runtime, runtime.i18n?.locales),
    ...(runtimeSeoHook && { loadSeoMeta: runtimeSeoHook }),
  } as T;
}

function createSiteHooks(config: SiteHooksConfig, runtime: SiteRuntimeConfig): ServerHooksOutput {
  const services = resolveRuntimeServices(runtime);
  const api = services.api ?? '';
  const site = runtime.site ?? '';
  const runtimeCtx: SiteRuntimeContext = {
    runtime,
    services,
    telemetry: services.telemetry,
    site: site || undefined,
  };
  const metadataContext = (markDegraded?: () => void): SiteRuntimeContext => ({
    ...runtimeCtx,
    [MARK_METADATA_DEGRADED]: markDegraded,
  });
  const fetchJson = (path: string, markDegraded?: () => void) =>
    api ? fetchMetadataJson(api + path, null, markDegraded) : Promise.resolve(null);

  // ─── i18n 缓存（一次创建，请求级复用）──────────────
  const runtimeLocale = runtime.i18n;
  const rememberLocale = runtimeLocale?.prefixDefault && runtimeLocale.rememberLocale;
  const intlCfg = rememberLocale
    ? { ...config.intl, ...resolveI18nConfig(runtimeLocale) }
    : (config.intl ?? {});
  const supportedLocales = intlCfg.locales?.length ? intlCfg.locales : undefined;
  const negotiationConfig = supportedLocales
    ? resolveI18nConfig(intlCfg)
    : { locales: ['zh-CN', 'en'], defaultLocale: intlCfg.defaultLocale ?? 'zh-CN' };
  // 默认 detect 优先级（业界标准 i18n 顺序）：
  //   1. URL pathname 前缀  /en-US/... → 'en-US'    ← 显式路由意图，最高优先级
  //   2. engine locale preference on the unprefixed root / legacy locale cookie
  //   3. Accept-Language 头                          ← 浏览器系统语言
  //   4. defaultLocale                              ← 兜底
  //
  // 关键：前缀路由（prefixDefault:true 等场景）下，URL 是源真值。如果不优先用
  // URL，curl /en-US 但 Accept-Language 是 zh 会被错误降级到 zh-CN，跟用户
  // 明确写在 URL 里的意图相反。
  // 业务侧可通过 intlCfg.detect 完全覆盖（任何 (req) => string 都行）。
  const resolveLocale =
    intlCfg.detect ??
    ((req: Request): string => {
      // 1. URL 前缀
      if (supportedLocales) {
        try {
          const pathname = new URL(req.url).pathname;
          // 客户端 RSC 导航 URL 带 `_.rsc` 后缀（如 `/ja_.rsc`），不剥掉的话
          // 首段会变成 `ja_.rsc` 命中不了 locale，从而错误回退到 cookie /
          // Accept-Language / defaultLocale —— 这正是「切换语言必须刷新才生效」
          // 的根因（RSC 导航拿到的 intl 语言与 URL 前缀不一致）。
          const cleanPath = pathname.endsWith('_.rsc')
            ? pathname.slice(0, -'_.rsc'.length) || '/'
            : pathname;
          const first = cleanPath.split('/')[1];
          if (first && supportedLocales.includes(first)) return first;
          if (cleanPath === '/' && rememberLocale && runtimeLocale) {
            const preference = readLocalePreference(req, runtimeLocale);
            if (preference) return preference;
          }
        } catch {
          // 非法 URL（极少见，比如内部调用喂了相对路径）→ 继续后续策略
        }
      }
      // 2. cookie
      const localeCookie = readCookie(req, 'locale');
      if (localeCookie) {
        const matchedCookie = supportedLocales
          ? matchConfiguredLocale(localeCookie, supportedLocales)
          : localeCookie;
        if (matchedCookie) return matchedCookie;
      }
      // 3. Accept-Language → 4. fallbackLocale
      return negotiateLocale(req.headers.get('accept-language'), negotiationConfig);
    });

  // No user hook can rewrite headers between these three built-in lookups.
  // Never memoize a custom detector or share preference data across requests.
  const locales = new WeakMap<Request, string>();
  const detectLocale =
    intlCfg.detect || config.beforeRequest
      ? resolveLocale
      : (req: Request) => {
          const known = locales.get(req);
          if (known !== undefined) return known;
          const locale = resolveLocale(req);
          locales.set(req, locale);
          return locale;
        };

  const fetchIntl = async (locale: string, markDegraded?: () => void): Promise<IntlPayload> => {
    if (intlCfg.load) {
      const r = await intlCfg.load(locale, metadataContext(markDegraded));
      return r ?? { locale, messages: {}, direction: rtlOf(locale) };
    }
    if (intlCfg.endpoint) {
      const url = resolveAdminUrl(intlCfg.endpoint, { locale }, runtimeCtx);
      const json = url ? await fetchMetadataJson(url, null) : null;
      if (json !== null && intlCfg.transform) {
        const transformed = await intlCfg.transform(json, locale);
        if (transformed && isUsableDictionary(transformed.messages)) {
          return {
            ...transformed,
            direction: transformed.direction ?? rtlOf(transformed.locale),
          };
        }
      }
      const messages = extractIntlMessagesOrNull(json, url ? markDegraded : undefined);
      return {
        locale,
        messages: messages ?? {},
        direction: rtlOf(locale),
      };
    }
    return { locale, messages: {}, direction: rtlOf(locale) };
  };
  const intlLoader = createCachedFetcher<string, IntlPayload>({
    key: locale => `intl:${locale}`,
    ttl: intlCfg.ttl ?? 60_000,
    swr: true,
    onDegraded: markUncacheable,
    fetch: intlCfg.compactFlight
      ? async (locale, degraded) => snapshotFlightIntl(await fetchIntl(locale, degraded))
      : fetchIntl,
    fallback: locale => ({ locale, messages: {}, direction: rtlOf(locale) }),
  });

  // ─── SEO 路由表编译 + 远程 loader 缓存（每个 pattern 一份）─────
  const seoRoutes: CompiledRoute[] = [];
  const seoCaches: Array<
    ReturnType<typeof createCachedFetcher<SeoRouteRequest, PageSeoMeta | null>>
  > = [];
  const seoLocaleConfig = supportedLocales ? resolveI18nConfig(intlCfg) : undefined;
  const seoPath = (pathname: string) =>
    seoLocaleConfig ? parseLocale(pathname, seoLocaleConfig).pathname : pathname;

  for (const [pattern, value] of Object.entries(config.seo ?? {})) {
    const { re, paramNames } = compileSeoPattern(pattern);

    if (typeof value === 'function') {
      // 自定义 resolver
      const resolve = value as (
        params: Record<string, string>
      ) => PageSeoMeta | null | Promise<PageSeoMeta | null>;
      seoRoutes.push({ re, paramNames, resolver: ({ params }) => resolve(params) });
      continue;
    }
    if ('endpoint' in value && typeof (value as SeoRemoteEntry).endpoint === 'string') {
      const remote = value as SeoRemoteEntry;
      const cache = createCachedFetcher<SeoRouteRequest, PageSeoMeta | null>({
        key: request => JSON.stringify(request),
        ttl: remote.ttl ?? 300_000,
        onDegraded: markUncacheable,
        fetch: async ({ params }, markDegraded) => {
          const data = await fetchJson(fillTemplate(remote.endpoint, params), markDegraded);
          if (data === null) return null;
          return remote.transform(data, { ...params });
        },
        fallback: () => null,
      });
      seoCaches.push(cache);
      seoRoutes.push({ re, paramNames, resolver: cache });
      continue;
    }
    if ('load' in value && typeof (value as SeoLocalEntry).load === 'function') {
      const local = value as SeoLocalEntry;
      const cache = createCachedFetcher<SeoRouteRequest, PageSeoMeta | null>({
        key: request => JSON.stringify(request),
        ttl: local.ttl ?? 300_000,
        onDegraded: markUncacheable,
        fetch: async ({ params }, markDegraded) =>
          local.load({ ...params }, metadataContext(markDegraded)),
        fallback: () => null,
      });
      seoCaches.push(cache);
      seoRoutes.push({ re, paramNames, resolver: cache });
      continue;
    }
    // 静态 meta
    const staticMeta = value as SeoStaticEntry;
    const withDefaults: PageSeoMeta = {
      ...staticMeta,
      canonical:
        staticMeta.canonical ??
        (site && pattern && pattern !== '/*' ? `${site}${pattern}` : staticMeta.canonical),
    };
    seoRoutes.push({ re, paramNames, staticMeta: withDefaults });
  }

  // ─── onError ─────
  const platformOnError = createPlatformOnError(runtime, runtimeCtx, config.serverErrorHeaders);
  const onError: ServerHooksOutput['onError'] = async (err, req, ctx) => {
    platformOnError(err, req, ctx);
    if (config.onError) {
      await config.onError(err, req, ctx);
    }
  };

  const output: ServerHooksOutput = {
    siteBaseUrl: site || undefined,
    apiBaseUrl: api || undefined,
    intl: rememberLocale ? intlCfg : config.intl,
    headExtras: config.headExtras,
    async beforeRequest(req, _engineCtx) {
      const locale = detectLocale(req);
      const userExt = config.beforeRequest ? await config.beforeRequest(req) : {};
      return { locale, ...userExt };
    },
    loadIntl(req) {
      // Preserve the async hook contract even when negotiation rejects the
      // header synchronously. Return the loader's promise on the common path.
      try {
        return intlLoader(detectLocale(req));
      } catch (error) {
        return Promise.reject(error);
      }
    },
    loadLanguageCatalog: createLanguageCatalog(runtime, runtimeLocale?.locales ?? supportedLocales),
    async loadSeoMeta(req) {
      if (!seoRoutes.length) return null;
      const url = new URL(req.url);
      const locale = detectLocale(req);
      // 客户端 RSC 导航 fetch 的 URL 带 _.rsc 后缀（详见 defaults/runtime/request.tsx）。
      // 先剥后缀，否则 /zh-CN/books/1_.rsc 永远 match 不到 /books/:id route → seoMeta=null →
      // 客户端导航后 head 不更新。HTML 请求没这个后缀，原行为不变。
      // SEO 表是按"业务规范路径"（'/' / '/books' / '/about'）入库的，
      // 不带 locale 前缀。请求 URL 是带前缀的（'/en-US/'、'/zh-CN/books'），
      // 直接喂给 admin 查不到。先用 parseLocale 把 locale 段剥掉，
      // 再去 seoRoutes 里匹配 + 调 admin endpoint。
      // locale 单独传给 resolver，支持 endpoint 模板里的 {locale}。
      const pathForRouting = url.pathname.endsWith(RSC_URL_POSTFIX)
        ? url.pathname.slice(0, -RSC_URL_POSTFIX.length) || '/'
        : url.pathname;
      const cleanPath = seoPath(pathForRouting);

      for (const route of seoRoutes) {
        if ('staticMeta' in route) {
          if (route.re.test(cleanPath)) return route.staticMeta;
          continue;
        }
        const { re, paramNames, resolver } = route;
        const m = cleanPath.match(re);
        if (m) {
          const params: Record<string, string> = {
            pathname: cleanPath,
            locale,
          };
          paramNames.forEach((n, i) => (params[n] = m[i + 1] ?? ''));
          return await resolver({ pathname: cleanPath, locale, params });
        }
      }
      return null;
    },
    onError,
  };
  const invalidate: Parameters<typeof registerContentInvalidator>[0] = scopes => {
    const locales = new Set(scopes.locales);
    if (scopes.allPageMetadata || locales.size) {
      intlLoader.invalidate(
        locale => !!scopes.allPageMetadata || locales.has(locale.toLowerCase())
      );
    }
    if (scopes.allPageMetadata || scopes.tags.length) {
      for (const cache of seoCaches) cache.invalidate();
      return;
    }
    if (!scopes.paths.length && !locales.size) return;
    const paths = new Set(
      scopes.paths.map(pathname => trimTrailingSlashes(seoPath(contentPathname(pathname))))
    );
    for (const cache of seoCaches) {
      cache.invalidate(
        ({ pathname, locale }) =>
          paths.has(trimTrailingSlashes(pathname)) || locales.has(locale.toLowerCase())
      );
    }
  };
  // Keep the weak listener alive when the runtime copies these hooks into a server entry.
  Object.defineProperty(output.loadIntl, CONTENT_INVALIDATOR, { value: invalidate });
  Object.defineProperty(output.loadSeoMeta, CONTENT_INVALIDATOR, { value: invalidate });
  registerContentInvalidator(invalidate, { weak: true });
  Object.defineProperty(output, '__configureRuntime', {
    enumerable: false,
    configurable: true,
    value: (nextRuntime: SiteRuntimeConfig) => createSiteHooks(config, nextRuntime),
  });
  return output;
}

function rtlOf(locale: string): 'ltr' | 'rtl' {
  return /^(ar|he|fa|ur)/.test(locale) ? 'rtl' : 'ltr';
}

function matchConfiguredLocale(
  value: string,
  supportedLocales: readonly string[]
): string | undefined {
  const lower = value.toLowerCase();
  const exact = supportedLocales.find(locale => locale.toLowerCase() === lower);
  if (exact) return exact;
  const prefix = lower.split('-')[0];
  return supportedLocales.find(locale => locale.toLowerCase().split('-')[0] === prefix);
}

function extractIntlMessagesOrNull(
  data: unknown,
  markDegraded?: () => void
): Record<string, unknown> | null {
  const body = isRecord(data) ? data : {};
  const dataValue = body.data;
  const candidate =
    body.strings ??
    body.messages ??
    (isRecord(dataValue) && 'strings' in dataValue ? dataValue.strings : dataValue);
  if (body.status !== false && isUsableDictionary(candidate)) return normalizeMessages(candidate);
  markDegraded?.();
  return null;
}

function isUsableDictionary(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && Object.values(value).some(hasMessageValue);
}

function hasMessageValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'boolean' || typeof value === 'number') return true;
  return !!value && typeof value === 'object' && Object.values(value).some(hasMessageValue);
}

function displayLanguageName(locale: string): string {
  try {
    return (
      new Intl.DisplayNames([locale], { type: 'language', fallback: 'none' }).of(locale) ?? locale
    );
  } catch (error) {
    if (error instanceof RangeError) return locale;
    throw error;
  }
}

function createLanguageCatalog(runtime: SiteRuntimeConfig, locales: readonly string[] = []) {
  const defaults = locales.map(locale => ({ locale, name: displayLanguageName(locale) }));
  const config = runtime.i18n?.catalog;
  if (!config || !locales.length) return async () => defaults;

  const ctx: SiteRuntimeContext = { runtime, services: resolveRuntimeServices(runtime) };
  const url = resolveAdminUrl(config.endpoint, {}, ctx);
  const load = createCachedFetcher<void, readonly LanguageCatalogEntry[]>({
    key: () => 'language-catalog',
    ttl: config.ttl ?? runtime.i18n?.ttl,
    onDegraded: markUncacheable,
    fallback: () => defaults,
    fetch: async () => {
      const json = url ? await fetchMetadataJson(url, runtime.i18n?.timeoutMs) : null;
      const entries: unknown = isRecord(json) ? json.data : json;
      if (!Array.isArray(entries)) throw new TypeError('Invalid language catalog response');

      const names = new Map<string, string>();
      for (const entry of entries as unknown[]) {
        if (
          !isRecord(entry) ||
          typeof entry.locale !== 'string' ||
          typeof entry.name !== 'string'
        ) {
          throw new TypeError('Invalid language catalog entry');
        }
        const name = entry.name.trim();
        if (name) names.set(entry.locale.toLowerCase(), name);
      }
      return defaults.map(({ locale, name }) => ({
        locale,
        name: names.get(locale.toLowerCase()) ?? name,
      }));
    },
  });
  const invalidate: Parameters<typeof registerContentInvalidator>[0] = scopes => {
    if (scopes.allPageMetadata || scopes.locales.length) load.invalidate();
  };
  Object.defineProperty(load, CONTENT_INVALIDATOR, { value: invalidate });
  registerContentInvalidator(invalidate, { weak: true });
  return load;
}

function normalizeMessages(messages: Record<string, unknown>): Record<string, unknown> {
  if (isFlatRecord(messages)) {
    return expandDottedRecord(messages);
  }
  return messages;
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

function normalizeAdminSeoFallbackEntries(
  entries: NonNullable<RuntimeSeoConfig['fallbackLocal']> = []
): readonly AdminSeoFallbackEntry[] {
  return entries.filter(
    entry => typeof entry.path === 'string'
  ) as unknown as readonly AdminSeoFallbackEntry[];
}

function createPlatformOnError(
  runtime: SiteRuntimeConfig,
  ctx: SiteRuntimeContext,
  serverErrorHeaders?: SiteHooksConfig['serverErrorHeaders']
): NonNullable<ServerHooksOutput['onError']> {
  const reportServerError = createServerErrorEndpointReporter(runtime, ctx, serverErrorHeaders);

  return (err, req, errorCtx) => {
    console.error('[onError]', {
      traceId: errorCtx.traceId,
      locale: errorCtx.locale,
      url: req.url,
      msg: err instanceof Error ? err.message : String(err),
    });
    reportServerError?.(err, req, errorCtx);
  };
}

function createServerErrorEndpointReporter(
  runtime: SiteRuntimeConfig,
  ctx: SiteRuntimeContext,
  serverErrorHeaders?: SiteHooksConfig['serverErrorHeaders']
): ((err: unknown, req: Request, errorCtx: ServerErrorContext) => void) | null {
  const config = runtime.telemetry;
  if (config === false || !config || config.errors === false) return null;

  const errors = config.errors ?? {};
  const endpoint = resolveAdminUrl(errors.endpoint ?? '/api/observability/errors', {}, ctx, {
    baseUrl: runtimeCtx => runtimeCtx.services.telemetry ?? runtimeCtx.services.api,
  });
  if (!endpoint) return null;

  const app = config.app ?? 'isr-engine-app';
  const release = config.release;
  const environment = config.environment;
  const includeQueryString = config.includeQueryString === true;

  return (err, req, errorCtx) => {
    const id = createServerReportId();
    if (!id) return;
    const report = normalizeServerErrorReport(err, req, errorCtx, {
      id,
      release,
      environment,
      includeQueryString,
    });

    if (serverErrorHeaders) {
      report.clientIp = errorCtx.clientIp;
      report.userAgent = req.headers.get('user-agent')?.slice(0, 768);
    }
    const body = JSON.stringify({ app, sentAt: Date.now(), reports: [report] });
    void fetch(endpoint, {
      redirect: 'error',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...serverErrorHeaders?.(body),
      },
      body,
      signal: typeof AbortSignal !== 'undefined' ? AbortSignal.timeout(1000) : undefined,
    }).catch(() => {
      /* 服务端错误上报不能阻断渲染兜底；失败交给进程日志和外层 adapter */
    });
  };
}

function normalizeServerErrorReport(
  err: unknown,
  req: Request,
  ctx: ServerErrorContext,
  options: {
    id: string;
    release?: string;
    environment?: string;
    includeQueryString?: boolean;
  }
): Record<string, unknown> {
  const error = err instanceof Error ? err : null;
  const message = error?.message || String(err);
  const name = error?.name || 'Error';
  const url = safeRequestPath(req.url, options.includeQueryString);

  return {
    id: options.id,
    ts: Date.now(),
    level: ctx.responseStatus && ctx.responseStatus < 500 ? 'warning' : 'error',
    message,
    name,
    stack: error?.stack,
    release: options.release,
    environment: options.environment,
    url,
    source: 'server-render',
    tags: {
      traceId: ctx.traceId,
      locale: ctx.locale,
    },
    extra: {
      method: req.method,
      responseStatus: ctx.responseStatus,
      requestType:
        req.method === 'POST'
          ? 'server-action'
          : url.split('?')[0].endsWith('_.rsc')
            ? 'rsc'
            : 'document',
      pathname: url.split('?')[0] || '/',
    },
    fingerprint: ['server-render', name, message.slice(0, 160)],
  };
}

function safeRequestPath(rawUrl: string, includeQueryString?: boolean): string {
  try {
    const url = new URL(rawUrl);
    return includeQueryString ? `${url.pathname}${url.search}` : url.pathname;
  } catch {
    return includeQueryString ? rawUrl : '/';
  }
}

function createServerReportId(): string | null {
  try {
    return `srv_${crypto.randomUUID()}`;
  } catch {
    // Optional reporting must not weaken IDs or interrupt rendering without Web Crypto.
    return null;
  }
}

async function fetchMetadataJson(
  url: string,
  timeoutMs: number | null = 1200,
  markDegraded?: () => void
): Promise<unknown> {
  try {
    return await requestMetadataJson(url, timeoutMs);
  } catch (error) {
    if (!(error instanceof MetadataHttpError && error.status === 404)) markDegraded?.();
    return null;
  }
}

function resolveAdminUrl(
  endpoint: string,
  vars: Record<string, string>,
  ctx: SiteRuntimeContext,
  options: { baseUrl?: RuntimeServiceBase } = {}
): string | null {
  return resolveMetadataUrl(fillTemplate(endpoint, vars), () =>
    resolveRuntimeServiceBase(ctx, options.baseUrl)
  );
}

function resolveRuntimeServiceBase(
  ctx: SiteRuntimeContext,
  baseUrl?: RuntimeServiceBase
): string | null {
  if (typeof baseUrl === 'function') {
    return baseUrl(ctx) ?? null;
  }
  if (baseUrl) return baseUrl;
  return ctx.services.api ?? null;
}

function resolveRuntimeServices(runtime: SiteRuntimeConfig): RuntimeServices {
  const services = runtime.services ?? {};
  const api = services.api;
  return {
    api,
    telemetry: services.telemetry ?? api,
  };
}

function hasRuntimeContentConfig(runtime: SiteRuntimeConfig): boolean {
  return !!(
    runtime.i18n?.endpoint ||
    runtime.i18n?.fallbackLocal ||
    runtime.seo?.endpoint ||
    runtime.seo?.fallbackLocal ||
    runtime.telemetry
  );
}

function normalizePathname(pathname: string): string {
  if (pathname === '/') return '/';
  return trimTrailingSlashes(pathname) || '/';
}

function seoFallbackKey(pathname: string, locale?: string): string {
  return JSON.stringify([typeof locale === 'string' ? locale.toLowerCase() : undefined, pathname]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isFlatRecord(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  return Object.keys(value as Record<string, unknown>).some(key => key.includes('.'));
}

function expandDottedRecord(flat: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(flat)) {
    const parts = key.split('.');
    let cur = out;
    parts.forEach((part, index) => {
      if (index === parts.length - 1) {
        cur[part] = value;
        return;
      }
      const next = cur[part];
      if (!next || typeof next !== 'object') cur[part] = {};
      cur = cur[part] as Record<string, unknown>;
    });
  }
  return out;
}

export { createOriginLimiter, OriginBusyError } from '../../utils/originLimiter';
