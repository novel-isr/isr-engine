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
import type { IntlPayload, PageSeoMeta } from './seo-runtime';
import type { RuntimeI18nConfig, RuntimeSeoConfig } from '../../types';
import { readCookie } from '../../utils/cookie';
import { negotiateLocale, parseLocale, resolveI18nConfig } from '../../runtime/i18n';
import { readLocalePreference } from '../../runtime/localePreference';
import { markUncacheable } from '../../context/CacheTagContext';
import {
  type SiteRuntimeConfig,
  CONTENT_INVALIDATOR,
  MARK_METADATA_DEGRADED,
  type SiteRuntimeContext,
  type DefineAdminSiteHooksOptions,
  type SeoStaticEntry,
  type SeoRemoteEntry,
  type SeoLocalEntry,
  type SiteHooksConfig,
  type ServerHooksOutput,
} from './siteHookContracts';
import {
  type SeoRouteRequest,
  type CompiledRoute,
  compileSeoPattern,
  createAdminSeoLoader,
  normalizeAdminSeoFallbackEntries,
} from './siteSeo';
import {
  createAdminIntlLoader,
  rtlOf,
  matchConfiguredLocale,
  extractIntlMessagesOrNull,
  isUsableDictionary,
  createLanguageCatalog,
} from './siteIntl';
import {
  fillTemplate,
  fetchMetadataJson,
  resolveAdminUrl,
  resolveRuntimeServices,
} from './siteMetadata';
import { createPlatformOnError } from './siteErrorReporter';
export type {
  SiteRuntimeConfig,
  SiteRuntimeContext,
  RuntimeServices,
  RuntimeServiceBase,
  IntlMessagesByLocale,
  CreateAdminIntlLoaderOptions,
  AdminSeoFallbackEntry,
  CreateAdminSeoLoaderOptions,
  DefineAdminSiteHooksOptions,
  IntlConfig,
  SeoStaticEntry,
  SeoRemoteEntry,
  SeoLocalEntry,
  SeoEntry,
  SiteHooksConfig,
  ServerHooksOutput,
} from './siteHookContracts';
export { createAdminIntlLoader } from './siteIntl';
export { createAdminSeoLoader } from './siteSeo';

export { getCookieHeader, parseCookieHeader, readCookie } from '../../utils/cookie';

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

function hasRuntimeContentConfig(runtime: SiteRuntimeConfig): boolean {
  return !!(
    runtime.i18n?.endpoint ||
    runtime.i18n?.fallbackLocal ||
    runtime.seo?.endpoint ||
    runtime.seo?.fallbackLocal ||
    runtime.telemetry
  );
}

export { createOriginLimiter, OriginBusyError } from '../../utils/originLimiter';
