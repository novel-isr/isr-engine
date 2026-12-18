import type { IntlPayload, PageSeoMeta } from './seo-runtime';
import type {
  DynamicSeoResolver,
  ISRConfig,
  LanguageCatalogEntry,
  RuntimeSeoConfig,
  RuntimeSeoFallbackEntry,
} from '../../types';
import type { I18nConfig } from '../../runtime/i18n';

export type SiteRuntimeConfig = ISRConfig['runtime'];

export const CONTENT_INVALIDATOR = Symbol('contentInvalidator');
export const MARK_METADATA_DEGRADED = Symbol('markMetadataDegraded');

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

export interface ServerErrorContext {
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
