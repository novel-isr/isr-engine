/**
 * defineSiteHooks 单元测试
 *
 * 覆盖：
 *   - locale 检测：cookie / Accept-Language / fallback
 *   - SEO 静态条目 + 远程条目 + custom resolver
 *   - 路由 :param 占位符匹配
 *   - intl loader 默认 fallback / RTL 标记
 *   - canonical 自动用 site + pattern
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  applyRuntimeToServerHooks,
  createAdminIntlLoader,
  createAdminSeoLoader,
  defineAdminSiteHooks,
  defineSiteHooks,
  type ServerHooksOutput,
} from '../defaults/runtime/defineSiteHooks';
import { resolveI18nConfig } from '../runtime/i18n';
import { invalidateContentCaches } from '../defaults/runtime/contentRevalidation';
import { getCacheTagStorage } from '../context/CacheTagContext';
import type { ISRConfig } from '../types';

const engineCtx = { traceId: 't', startedAt: 0 };

function runtime(overrides: Record<string, unknown> = {}): ISRConfig['runtime'] {
  const services = overrides.services as Partial<ISRConfig['runtime']['services']> | undefined;
  return {
    site: undefined,
    redis: undefined,
    experiments: {},
    i18n: undefined,
    seo: undefined,

    telemetry: false,
    ...overrides,
    services: { api: undefined, telemetry: undefined, ...services },
  } as ISRConfig['runtime'];
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('runtime language catalog', () => {
  const locales = ['en', 'ja'];
  const nativeNames = [
    { locale: 'en', name: 'English' },
    { locale: 'ja', name: '日本語' },
  ];

  it('uses native names without loading dictionaries when no endpoint is configured', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const hooks = applyRuntimeToServerHooks({}, runtime({ i18n: { locales } }));
    expect(await hooks.loadLanguageCatalog?.()).toEqual(nativeNames);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('retries an unavailable catalog, coalesces reads and refreshes on publication', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ data: null }))
      .mockResolvedValueOnce(
        Response.json({
          data: [
            { locale: 'JA', name: ' 日本語版 ' },
            { locale: 'fr', name: 'Français' },
          ],
        })
      )
      .mockResolvedValueOnce(Response.json([{ locale: 'ja', name: '日本語サイト' }]));
    const hooks = applyRuntimeToServerHooks(
      {},
      runtime({
        services: { api: 'https://api.example.com' },
        i18n: { locales, catalog: { endpoint: '/languages' }, ttl: 60_000 },
      })
    );
    expect(await hooks.loadLanguageCatalog?.()).toEqual(nativeNames);
    const fresh = [
      { locale: 'en', name: 'English' },
      { locale: 'ja', name: '日本語版' },
    ];
    expect(
      await Promise.all([hooks.loadLanguageCatalog?.(), hooks.loadLanguageCatalog?.()])
    ).toEqual([fresh, fresh]);
    expect(await hooks.loadLanguageCatalog?.()).toEqual(fresh);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenCalledWith('https://api.example.com/languages', expect.any(Object));

    invalidateContentCaches({ locales: ['ja'], paths: [], tags: [], sitemap: false });
    expect(await hooks.loadLanguageCatalog?.()).toEqual([
      { locale: 'en', name: 'English' },
      { locale: 'ja', name: '日本語サイト' },
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});

describe('defineSiteHooks: locale detection', () => {
  it('requests the configured language even when its local fallback is missing', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ strings: { title: '記事' } }));
    const hooks = applyRuntimeToServerHooks<Partial<ServerHooksOutput>>(
      {},
      runtime({
        services: { api: 'https://api.example.com' },
        i18n: {
          locales: ['en', 'ja'],
          defaultLocale: 'en',
          endpoint: '/i18n/{locale}',
          fallbackLocal: { en: { title: 'Articles' } },
        },
      })
    );
    expect(await hooks.loadIntl?.(new Request('https://example.com/ja'))).toMatchObject({
      locale: 'ja',
      messages: { title: '記事' },
    });
    expect(fetchSpy).toHaveBeenCalledWith('https://api.example.com/i18n/ja', expect.any(Object));
  });

  it('leaves SEO-only responses cacheable when the optional default dictionary is absent', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));
    const hooks = applyRuntimeToServerHooks<Partial<ServerHooksOutput>>(
      {},
      runtime({
        services: { api: 'https://api.example.com' },
        seo: { endpoint: '/seo' },
      })
    );
    const cacheContext = { tags: new Set<string>(), uncacheable: false };
    await getCacheTagStorage().run(cacheContext, async () => {
      expect(await hooks.loadIntl?.(new Request('https://example.com'))).toMatchObject({
        messages: {},
      });
    });
    expect(cacheContext.uncacheable).toBe(false);
  });

  it('uses the runtime preference and URL locales with a custom dictionary loader', async () => {
    const routing = { locales: ['en', 'ja'], defaultLocale: 'en', prefixDefault: true };
    const configured = runtime({ i18n: { ...routing, rememberLocale: true } });
    const custom = defineSiteHooks({ intl: { load: async locale => ({ locale, messages: {} }) } });
    for (const hooks of [defineAdminSiteHooks(), custom]) {
      const runtimeHooks = applyRuntimeToServerHooks(hooks, configured);
      expect(resolveI18nConfig(runtimeHooks.intl)).toEqual({
        ...routing,
        rememberLocale: true,
      });
      const headers = { cookie: 'isr_locale=ja', 'accept-language': 'ja' };
      expect(
        (await runtimeHooks.loadIntl(new Request('https://example.com/en', { headers })))?.locale
      ).toBe('en');
    }
  });

  it('cookie locale 优先', async () => {
    const hooks = defineSiteHooks({});
    const req = new Request('http://x.com', { headers: { cookie: 'a=b; locale=fr; c=d' } });
    const ext = await hooks.beforeRequest(req, engineCtx);
    expect(ext.locale).toBe('fr');
  });

  it('无 cookie 时按 accept-language 前缀', async () => {
    const hooks = defineSiteHooks({});
    expect(
      (
        await hooks.beforeRequest(
          new Request('http://x.com', { headers: { 'accept-language': 'en-US,en' } }),
          engineCtx
        )
      ).locale
    ).toBe('en');
    expect(
      (
        await hooks.beforeRequest(
          new Request('http://x.com', { headers: { 'accept-language': 'zh-CN,zh' } }),
          engineCtx
        )
      ).locale
    ).toBe('zh-CN');
  });

  it('都无时用 defaultLocale', async () => {
    const hooks = defineSiteHooks({ intl: { defaultLocale: 'ja' } });
    const ext = await hooks.beforeRequest(new Request('http://x.com'), engineCtx);
    expect(ext.locale).toBe('ja');
  });

  it('自定义 detect 完全覆盖', async () => {
    const hooks = defineSiteHooks({ intl: { detect: () => 'custom' } });
    const ext = await hooks.beforeRequest(
      new Request('http://x.com', { headers: { cookie: 'locale=zh' } }),
      engineCtx
    );
    expect(ext.locale).toBe('custom');
  });

  it('beforeRequest 用户扩展字段合并', async () => {
    const hooks = defineSiteHooks({ beforeRequest: () => ({ user: 'u1' }) });
    const ext = await hooks.beforeRequest(new Request('http://x.com'), engineCtx);
    expect(ext).toMatchObject({ locale: 'zh-CN', user: 'u1' });
  });
});

describe('defineSiteHooks: SEO 路由表', () => {
  it('静态条目按 pattern 命中 + canonical 自动补齐', async () => {
    const hooks = applyRuntimeToServerHooks(
      defineSiteHooks({
        seo: {
          '/about': { title: 'About', description: 'd' },
        },
      }),
      runtime({ site: 'https://x.com' })
    );
    const meta = await hooks.loadSeoMeta(new Request('http://x.com/about'));
    expect(meta?.title).toBe('About');
    expect(meta?.canonical).toBe('https://x.com/about');
  });

  it(':param 占位符 + 远程 endpoint + transform', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ data: { name: '诡秘之主' } }), { status: 200 })
      );
    const hooks = applyRuntimeToServerHooks(
      defineSiteHooks({
        seo: {
          '/books/:id': {
            endpoint: '/api/books/{id}',
            transform: (data, params) => ({
              title: `${(data as { data: { name: string } }).data.name} · ${params.id}`,
              ogType: 'article',
            }),
          },
        },
      }),
      runtime({ services: { api: 'http://api.x' } })
    );
    const meta = await hooks.loadSeoMeta(new Request('http://x.com/books/42'));
    expect(meta?.title).toBe('诡秘之主 · 42');
    expect(fetchSpy).toHaveBeenCalledWith('http://api.x/api/books/42');
  });

  it('未匹配返回 null', async () => {
    const hooks = defineSiteHooks({ seo: { '/': { title: 'home' } } });
    const meta = await hooks.loadSeoMeta(new Request('http://x.com/no-match'));
    expect(meta).toBeNull();
  });

  it('远程拉取失败 → fallback null', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('boom'));
    const hooks = applyRuntimeToServerHooks(
      defineSiteHooks({
        seo: {
          '/books/:id': {
            endpoint: '/api/books/{id}',
            transform: () => ({ title: 'x' }),
          },
        },
      }),
      runtime({ services: { api: 'http://api.x' } })
    );
    const meta = await hooks.loadSeoMeta(new Request('http://x.com/books/1'));
    expect(meta).toBeNull();
  });

  it('自定义 resolver function 直接返回 PageSeoMeta', async () => {
    const hooks = defineSiteHooks({
      seo: {
        '/custom': () => ({ title: 'CUSTOM' }),
      },
    });
    const meta = await hooks.loadSeoMeta(new Request('http://x.com/custom'));
    expect(meta?.title).toBe('CUSTOM');
  });

  it('matches a named route with an optional descendant suffix in the site hooks table', async () => {
    const resolve = vi.fn(() => ({ title: 'Work' }));
    const hooks = defineSiteHooks({ seo: { '/work/:id/*': resolve } });
    expect(await hooks.loadSeoMeta(new Request('https://site.test/work/arcane'))).toEqual({
      title: 'Work',
    });
    expect(await hooks.loadSeoMeta(new Request('https://site.test/work/arcane/credits'))).toEqual({
      title: 'Work',
    });
    expect(resolve).toHaveBeenLastCalledWith({
      id: 'arcane',
      pathname: '/work/arcane/credits',
      locale: expect.any(String),
    });
    expect(await hooks.loadSeoMeta(new Request('https://site.test/workshop/arcane'))).toBeNull();
  });
});

describe('defineSiteHooks: i18n loader', () => {
  it('endpoint 模板替换 + 返回 messages', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: { hello: '你好' } }), { status: 200 })
    );
    const hooks = applyRuntimeToServerHooks(
      defineSiteHooks({
        intl: { endpoint: '/api/i18n?locale={locale}' },
      }),
      runtime({ services: { api: 'http://api.x' } })
    );
    const intl = await hooks.loadIntl(
      new Request('http://x.com', { headers: { cookie: 'locale=zh-CN' } })
    );
    expect(intl?.locale).toBe('zh-CN');
    expect(intl?.messages).toEqual({ hello: '你好' });
    expect(intl?.direction).toBe('ltr');
  });

  it('RTL 语言自动标记', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('null', { status: 200 }));
    const hooks = applyRuntimeToServerHooks(
      defineSiteHooks({ intl: { endpoint: '/x?l={locale}' } }),
      runtime({ services: { api: 'http://api.x' } })
    );
    const intl = await hooks.loadIntl(
      new Request('http://x.com', { headers: { cookie: 'locale=ar' } })
    );
    expect(intl?.direction).toBe('rtl');
  });

  it('endpoint + load 都不传 → 空 messages', async () => {
    const hooks = defineSiteHooks({});
    const intl = await hooks.loadIntl(new Request('http://x.com'));
    expect(intl?.messages).toEqual({});
  });

  it('自定义 load 函数完全覆盖', async () => {
    const hooks = defineSiteHooks({
      intl: { load: async loc => ({ locale: loc, messages: { custom: 1 } }) },
    });
    const intl = await hooks.loadIntl(new Request('http://x.com'));
    expect(intl?.messages).toEqual({ custom: 1 });
  });
});

describe('admin loaders', () => {
  it('createAdminIntlLoader 使用 runtime.services.api 拉远端并展开 dotted keys', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ strings: { 'home.title': '首页' } }), { status: 200 })
      );
    const hooks = applyRuntimeToServerHooks(
      defineSiteHooks({
        intl: {
          locales: ['zh', 'en'],
          defaultLocale: 'zh',
          load: createAdminIntlLoader({
            endpoint: '/api/i18n/{locale}/manifest',
            fallbackMessages: { zh: { 'home.title': '本地首页' } },
            defaultLocale: 'zh',
          }),
        },
      }),
      runtime({ services: { api: 'http://api.x' } })
    );
    const intl = await hooks.loadIntl(
      new Request('http://x.com', { headers: { cookie: 'locale=zh' } })
    );
    expect(fetchSpy).toHaveBeenCalledWith('http://api.x/api/i18n/zh/manifest', expect.any(Object));
    expect(intl?.messages).toEqual({ home: { title: '首页' } });
    expect(intl?.source).toBe('remote');
  });

  it('createAdminIntlLoader 远端失败时使用本地 fallback 与默认 locale', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    const hooks = applyRuntimeToServerHooks(
      defineSiteHooks({
        intl: {
          locales: ['zh', 'en'],
          defaultLocale: 'zh',
          load: createAdminIntlLoader({
            fallbackMessages: { zh: { 'home.title': '本地首页' } },
            defaultLocale: 'zh',
          }),
        },
      }),
      runtime({ services: { api: 'http://api.x' } })
    );
    const intl = await hooks.loadIntl(
      new Request('http://x.com', { headers: { cookie: 'locale=fr' } })
    );
    expect(intl?.locale).toBe('zh');
    expect(intl?.messages).toEqual({ home: { title: '本地首页' } });
    expect(intl?.source).toBe('local-fallback');
  });

  it('createAdminSeoLoader 使用 runtime.services.api 拉远端 SEO', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ data: { title: '远端 SEO' } }), { status: 200 })
      );
    const hooks = applyRuntimeToServerHooks(
      defineSiteHooks({
        seo: {
          '/*': {
            load: createAdminSeoLoader({
              endpoint: '/api/seo?path={pathname}',
              fallbackEntries: [{ path: '/', title: '本地 SEO', group: 'marketing' }],
            }),
          },
        },
      }),
      runtime({ services: { api: 'http://api.x' } })
    );
    const meta = await hooks.loadSeoMeta(new Request('http://x.com/'));
    expect(fetchSpy).toHaveBeenCalledWith('http://api.x/api/seo?path=%2F', expect.any(Object));
    expect(meta?.title).toBe('远端 SEO');
  });

  it('createAdminSeoLoader 远端失败时按 pathname 命中本地 fallback 并去除管理字段', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    const hooks = applyRuntimeToServerHooks(
      defineSiteHooks({
        seo: {
          '/*': {
            load: createAdminSeoLoader({
              fallbackEntries: [{ path: '/about', title: '关于', group: 'system' }],
            }),
          },
        },
      }),
      runtime({ services: { api: 'http://api.x' } })
    );
    const meta = await hooks.loadSeoMeta(new Request('http://x.com/about'));
    expect(meta).toEqual({ title: '关于' });
  });

  it('prefers the first matching locale snapshot and falls back to a locale-neutral row', async () => {
    const hooks = applyRuntimeToServerHooks<Partial<ServerHooksOutput>>(
      {},
      runtime({
        i18n: { locales: ['en', 'ja', 'zh-CN'], defaultLocale: 'en' },
        seo: {
          fallbackLocal: [
            { path: '/about', title: 'About', group: 'shared' },
            { path: '/about/', title: 'Duplicate shared row' },
            { locale: 'ja', path: '/about/', title: 'サイトについて', group: 'marketing' },
            { locale: 'ja', path: '/about', title: 'Duplicate' },
            { locale: 'zh-cn', path: '/about', title: '关于本站' },
            { locale: 'ja', path: '/only-in-ja', title: '日本語' },
          ],
        },
      })
    );
    const load = (path: string) => hooks.loadSeoMeta?.(new Request(`https://site.test${path}`));

    expect(await load('/ja/about_.rsc')).toEqual({ title: 'サイトについて' });
    expect(await load('/zh-CN/about')).toEqual({ title: '关于本站' });
    expect(await load('/about/')).toEqual({ title: 'About' });
    expect(await load('/only-in-ja')).toBeNull();
  });

  it('defineAdminSiteHooks 从 runtime.i18n/runtime.seo 生成商业默认 SiteHooks', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    const hooks = applyRuntimeToServerHooks(
      defineAdminSiteHooks(),
      runtime({
        services: { api: 'http://api.x' },
        i18n: {
          locales: ['zh', 'en'],
          defaultLocale: 'zh',
          fallbackLocal: { zh: { 'home.title': '首页' } },
        },
        seo: { fallbackLocal: [{ path: '/', title: '首页 SEO' }] },
      })
    );
    const intl = await hooks.loadIntl(
      new Request('http://x.com', { headers: { cookie: 'locale=zh' } })
    );
    const meta = await hooks.loadSeoMeta(new Request('http://x.com/'));
    expect(intl?.messages).toEqual({ home: { title: '首页' } });
    expect(intl?.source).toBe('local-fallback');
    expect(meta).toEqual({ title: '首页 SEO' });
  });

  it('passes the full relative tail of /* to a dynamic SEO resolver', async () => {
    const resolve = vi.fn(({ params }: { params: Record<string, string> }) => ({
      title: params.wildcard || 'Home',
    }));
    const hooks = applyRuntimeToServerHooks(
      defineAdminSiteHooks(),
      runtime({ seo: { dynamicResolvers: [{ pattern: '/*', resolve }] } })
    );
    const load = (path: string) => hooks.loadSeoMeta(new Request(`https://site.test${path}`));

    expect(await load('/work/arcane')).toEqual({ title: 'work/arcane' });
    expect(await load('/')).toEqual({ title: 'Home' });
    expect(resolve).toHaveBeenLastCalledWith(
      expect.objectContaining({ pathname: '/', params: { wildcard: '' } })
    );
  });

  it('preserves named captures and literal punctuation with a wildcard suffix', async () => {
    const hooks = applyRuntimeToServerHooks(
      defineAdminSiteHooks(),
      runtime({
        seo: {
          dynamicResolvers: [
            {
              pattern: '/work/v1.0/:id/*',
              resolve: ({ params }: { params: Record<string, string> }) => ({
                title: [params.id, params.wildcard].filter(Boolean).join('/'),
              }),
            },
            {
              pattern: '/work/:id',
              resolve: ({ params }: { params: Record<string, string> }) => ({ title: params.id }),
            },
          ],
        },
      })
    );
    const load = (path: string) => hooks.loadSeoMeta(new Request(`https://site.test${path}`));

    expect(await load('/work/v1.0/arcane/credits/cast')).toEqual({ title: 'arcane/credits/cast' });
    expect(await load('/work/v1.0/arcane')).toEqual({ title: 'arcane' });
    expect(await load('/work/v1x0/arcane/credits')).toBeNull();
    expect(await load('/work/arcane')).toEqual({ title: 'arcane' });
  });

  it('automatically installs the SEO loader when runtime dynamic resolvers are the only content config', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 404 }));
    const beforeRequest = vi.fn(async (_req: Request, { traceId }: typeof engineCtx) => ({
      traceId,
    }));
    const hooks = applyRuntimeToServerHooks<Partial<ServerHooksOutput>>(
      { beforeRequest },
      runtime({
        services: { api: 'https://admin.test' },
        seo: {
          dynamicResolvers: [
            {
              pattern: '/work/:id',
              resolve: ({ params }: { params: Record<string, string> }) => ({ title: params.id }),
            },
          ],
        },
      })
    );
    const req = new Request('https://site.test/work/arcane');
    expect(hooks.beforeRequest).toBe(beforeRequest);
    expect(await hooks.beforeRequest?.(req, engineCtx)).toEqual({ traceId: engineCtx.traceId });
    expect(hooks.loadIntl).toBeUndefined();
    expect(await hooks.loadSeoMeta?.(req)).toEqual({
      title: 'arcane',
    });
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      'https://admin.test/api/seo?path=%2Fwork%2Farcane',
      expect.any(Object)
    );
  });

  it('applyRuntimeToServerHooks 在没有 entry.server 数据 loader 时自动使用 runtime 配置', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    const hooks = applyRuntimeToServerHooks(
      {
        beforeRequest: (req: Request) => ({
          tenantId: req.headers.get('x-tenant-id') ?? 'public',
        }),
      },
      runtime({
        services: { api: 'http://api.x' },
        i18n: {
          locales: ['zh', 'en'],
          defaultLocale: 'zh',
          fallbackLocal: { zh: { 'home.title': '首页' } },
        },
        seo: { fallbackLocal: [{ path: '/', title: '首页 SEO' }] },
      })
    ) as unknown as ServerHooksOutput;
    const ctx = await hooks.beforeRequest(
      new Request('http://x.com', {
        headers: { cookie: 'locale=zh', 'x-tenant-id': 'tenant-a' },
      }),
      { traceId: 't1', startedAt: 1 }
    );
    const intl = await hooks.loadIntl(
      new Request('http://x.com', { headers: { cookie: 'locale=zh' } })
    );
    const meta = await hooks.loadSeoMeta(new Request('http://x.com/'));
    expect(ctx).toEqual({ locale: 'zh', tenantId: 'tenant-a' });
    expect(intl?.messages).toEqual({ home: { title: '首页' } });
    expect(meta).toEqual({ title: '首页 SEO' });
  });
});

describe('defineSiteHooks: onError', () => {
  it('默认 console.error', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const hooks = defineSiteHooks({});
    hooks.onError(new Error('x'), new Request('http://x.com'), { traceId: 't1' });
    expect(spy).toHaveBeenCalledWith(
      '[onError]',
      expect.objectContaining({ traceId: 't1', msg: 'x' })
    );
  });

  it('自定义 onError 作为业务补充回调追加执行', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const cb = vi.fn();
    const hooks = defineSiteHooks({ onError: cb });
    const err = new Error('boom');
    await hooks.onError(err, new Request('http://x.com'), { traceId: 't' });
    expect(cb).toHaveBeenCalledWith(err, expect.any(Request), { traceId: 't' });
  });

  it('authenticates the original request details and reports invalid actions as warnings', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const send = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 202 }));
    const sign = vi.fn((_body: string) => ({ 'x-test-signature': 'signed' }));
    const hooks = applyRuntimeToServerHooks(
      defineSiteHooks({ serverErrorHeaders: sign }),
      runtime({
        services: { telemetry: 'https://admin.example.com' },
        telemetry: { app: 'test', errors: { endpoint: '/errors' } },
      })
    );
    await hooks.onError(
      new Error('Invalid action'),
      new Request('https://site.test/', {
        method: 'POST',
        headers: { 'user-agent': 'Example', 'x-forwarded-for': '192.0.2.1' },
      }),
      { traceId: 'trace', responseStatus: 400, clientIp: '203.0.113.1' }
    );
    const init = send.mock.calls[0][1];
    expect(sign).toHaveBeenCalledWith(init?.body);
    expect(init?.headers).toMatchObject({ 'x-test-signature': 'signed' });
    expect(JSON.parse(String(init?.body)).reports[0]).toMatchObject({
      clientIp: '203.0.113.1',
      userAgent: 'Example',
      level: 'warning',
      extra: { method: 'POST', responseStatus: 400, requestType: 'server-action' },
    });
  });

  it('runtime.telemetry.errors 上报服务端渲染错误且默认不带 query', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 202 }));
    const hooks = applyRuntimeToServerHooks(
      defineAdminSiteHooks(),
      runtime({
        services: { telemetry: 'https://admin.example.com' },
        telemetry: {
          app: 'novel-rating',
          release: '1.2.3',
          environment: 'test',
          includeQueryString: false,
          errors: {
            endpoint: '/api/observability/errors',
          },
        },
      })
    );

    hooks.onError(new Error('render boom'), new Request('http://site.test/books?token=secret'), {
      traceId: 'trace-1',
      locale: 'zh',
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      'https://admin.example.com/api/observability/errors',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'content-type': 'application/json',
        }),
      })
    );
    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(body).toMatchObject({
      app: 'novel-rating',
      reports: [
        expect.objectContaining({
          level: 'error',
          message: 'render boom',
          release: '1.2.3',
          environment: 'test',
          url: '/books',
          source: 'server-render',
          tags: { traceId: 'trace-1', locale: 'zh' },
        }),
      ],
    });
    expect(JSON.stringify(body)).not.toContain('token=secret');
  });
});
