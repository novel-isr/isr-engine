/**
 * defineClientEntry —— FaaS 风格的浏览器入口工厂
 *
 * 用户态写法（覆盖 engine 默认行为）：
 *
 *   // src/entry.tsx
 *   export default {
 *     devInspector: true,
 *     // beforeStart / onNavigate / onActionError 是高级逃生口：
 *     // 普通 PV、Web Vitals、全局错误、Server Action 错误由 runtime.telemetry 自动处理。
 *   };
 *
 * 不传任何 hook 时（engine 默认入口的写法）：
 *
 *   defineClientEntry();    // 一行搞定
 *
 * Hook 之外的全部协议细节（initial Flight 反序列化 / hydrateRoot vs createRoot 决策 /
 * popstate / pushState 拦截 / Server Action setServerCallback / HMR）由本工厂内部
 * 固化实现，用户**不需要**了解或重写。
 */
import {
  createFromFetch,
  createFromReadableStream,
  createTemporaryReferenceSet,
  encodeReply,
  setServerCallback,
} from '@vitejs/plugin-rsc/browser';
import * as React from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { rscStream } from 'rsc-html-stream/client';

import { GlobalErrorBoundary } from './error-boundary';
import { createNavigationRequestLifecycle } from './navigation-request.client';
import {
  createPrefetcher,
  isPrimaryLinkClick,
  isRscNavigation,
  shouldPrefetch as canPrefetch,
  type PrefetchConnection,
} from './client-navigation-policy';
import { HydrationShell } from './hydration-shell';
import { createRscRenderRequest, type RscRenderRequestOptions } from './request';
import { DevStyleCommitBoundary } from './dev-style-commit-boundary.client';
import {
  completeDevStyleNavigation,
  prepareDevStyleTree,
  registerDevStyleRegistry,
  runWithDevStyleNavigation,
} from './dev-style-navigation.client';
import { getOrCreateDevStyleRegistry } from './dev-style-registry.client';
import { observeDevRscResponse } from './dev-rsc-response.client';
import {
  createNavigationScroll,
  historyStateWithScrollEntry,
  isInternalNavigationHistoryMutation,
  pushLinkNavigation,
  syncBrowserUrlToFinalRedirect,
  type HistoryChange,
} from './navigation-history.client';
import { installLocaleLinks } from './locale-links.client';
import { installDevRenderInspector } from './dev-render-inspector';
import { setClientI18n } from '../../runtime/i18n-store';
import { applySeoToDocument, clearInjectedSeo, type PageSeoMeta } from './seo-runtime';
import {
  installBrowserObservability,
  type BrowserObservabilityHandle,
  type BrowserObservabilityOptions,
} from './browserObservability';
import { decodeFlightIntl, type FlightIntl } from './flight-intl';

interface DefaultRscPayload {
  root: React.ReactNode;
  intl?: FlightIntl | null;
  /** 与 server entry 对齐 —— 客户端 RSC 导航时把 meta 同步到 document.head */
  seoMeta?: PageSeoMeta | null;
  /** canonical / og:image 转绝对 URL 用 */
  siteBaseUrl?: string | null;
  routeStatus?: 404;
  formState?: import('react-dom/client').ReactFormState;
  returnValue?: { ok: boolean; data: unknown };
}

interface DefaultRscPayloadState {
  payload: DefaultRscPayload;
  generation: number | undefined;
  styleIds: string[];
  finishNavigation?: () => void;
}

async function preparePayloadDevStyles(generation: number | undefined): Promise<string[]> {
  if (!import.meta.env.DEV || generation === undefined) return [];
  return prepareDevStyleTree(generation);
}

function createPayloadState(
  payload: DefaultRscPayload,
  generation: number | undefined,
  styleIds: string[] = [],
  finishNavigation?: () => void
): DefaultRscPayloadState {
  return { payload, generation, styleIds, finishNavigation };
}

type TemporaryReferences = ReturnType<typeof createTemporaryReferenceSet>;

interface FetchedRscPayload {
  payload: DefaultRscPayload;
  response: Response;
  requestedUrl: string;
  styleIds: string[];
}

async function fetchRscResponse(
  request: Request,
  temporaryReferences?: TemporaryReferences
): Promise<FetchedRscPayload> {
  const responsePromise = fetch(request);
  if (!import.meta.env.DEV) {
    const payload = await createFromFetch<DefaultRscPayload>(
      responsePromise,
      temporaryReferences ? { temporaryReferences } : undefined
    );
    return { payload, response: await responsePromise, requestedUrl: request.url, styleIds: [] };
  }

  const observationPromise = responsePromise.then(observeDevRscResponse);
  const payload = await createFromFetch<DefaultRscPayload>(
    observationPromise.then(observation => observation.response),
    temporaryReferences ? { temporaryReferences } : undefined
  );
  const observation = await observationPromise;
  await observation.completed;
  return {
    payload,
    response: observation.original,
    requestedUrl: request.url,
    styleIds: [],
  };
}

async function prepareFetchedDevStyles(
  result: FetchedRscPayload,
  generation: number | undefined
): Promise<void> {
  result.styleIds = await preparePayloadDevStyles(generation);
}

function transitionPayload(
  setState: (state: DefaultRscPayloadState) => void,
  state: DefaultRscPayloadState
): void {
  // App head nodes must be reconciled without the previous route's injected tags.
  clearInjectedSeo();
  React.startTransition(() => setState(state));
}

function PayloadRoot({
  payload,
  generation,
  styleIds,
  finishNavigation,
}: DefaultRscPayloadState): React.ReactNode {
  React.useLayoutEffect(() => {
    applySeoToDocument(payload.seoMeta, payload.siteBaseUrl ?? undefined, payload.routeStatus);
  }, [payload]);
  React.useLayoutEffect(() => {
    finishNavigation?.();
  }, [finishNavigation]);
  if (!import.meta.env.DEV || generation === undefined) return payload.root;
  return (
    <DevStyleCommitBoundary key={generation} generation={generation} styleIds={styleIds}>
      {payload.root}
    </DevStyleCommitBoundary>
  );
}

function devStyleRequestOptions(
  generation: number | undefined
): RscRenderRequestOptions | undefined {
  if (!import.meta.env.DEV || generation === undefined) return undefined;
  return { devStyleGeneration: generation };
}

/**
 * csr-shell 友好降级页 —— 服务端崩溃时给用户的最终页面
 *
 * 设计原则：
 *   - 不尝试自动恢复（自动 _.rsc fetch 大概率也失败 —— server 还没起来）
 *   - 不让任何 server 错误进 React 树（避免 console 噪声 + 错误传播）
 *   - 给用户明确状态（不是白屏，不是错误堆栈）+ 显式 retry 按钮
 *
 * 类比：成熟产品的 outage / recovery 页面。
 */
function CsrShellFallback(): React.ReactElement {
  return React.createElement(
    'html',
    { lang: 'zh-CN' },
    React.createElement(
      'head',
      null,
      React.createElement('meta', { charSet: 'utf-8' }),
      React.createElement('title', null, '服务暂时不可用'),
      React.createElement('style', {
        dangerouslySetInnerHTML: {
          __html: `
            :root { color-scheme: dark; }
            body { margin:0; background:#111418; color:#e7edf4; font:14px Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
            .csr-shell-page { min-height:100vh; display:grid; place-items:center; padding:32px 20px; }
            .csr-shell-card { width:min(520px,100%); padding:28px; border:1px solid rgba(255,255,255,.12); border-radius:8px; background:#171b21; box-shadow:0 24px 80px rgba(0,0,0,.32); }
            .csr-shell-badge { display:inline-flex; align-items:center; height:24px; padding:0 10px; border:1px solid rgba(125,211,252,.24); border-radius:999px; background:rgba(14,165,233,.12); color:#7dd3fc; font-size:12px; font-weight:700; letter-spacing:0; }
            .csr-shell-card h1 { margin:18px 0 8px; color:#f8fafc; font-size:clamp(24px,4vw,34px); line-height:1.15; letter-spacing:0; }
            .csr-shell-card p { margin:0; color:#aab4c1; line-height:1.7; }
            .csr-shell-grid { display:grid; gap:10px; margin-top:22px; }
            .csr-shell-row { display:flex; justify-content:space-between; gap:16px; padding:12px; border:1px solid rgba(255,255,255,.08); border-radius:8px; background:rgba(255,255,255,.04); }
            .csr-shell-row span:first-child { color:#8894a3; }
            .csr-shell-row span:last-child { color:#f8fafc; font-weight:700; text-align:right; }
            .csr-shell-page button { min-height:38px; margin-top:22px; padding:0 16px; border:0; border-radius:6px; background:#f97316; color:#111418; font-weight:800; cursor:pointer; }
            .csr-shell-page button:focus-visible { outline:2px solid #fed7aa; outline-offset:2px; }
            .csr-shell-page button:hover { background:#fb923c; }
          `,
        },
      })
    ),
    React.createElement(
      'body',
      null,
      React.createElement(
        'div',
        { className: 'csr-shell-page' },
        React.createElement(
          'main',
          { className: 'csr-shell-card', role: 'status', 'aria-live': 'polite' },
          React.createElement('span', { className: 'csr-shell-badge' }, 'CSR fallback'),
          React.createElement('h1', null, '服务端暂时不可用'),
          React.createElement(
            'p',
            null,
            '客户端自救也未能拿到 RSC 数据。请稍后重新加载，或检查服务端日志。'
          ),
          React.createElement(
            'div',
            { className: 'csr-shell-grid', 'aria-label': '降级状态' },
            React.createElement(
              'div',
              { className: 'csr-shell-row' },
              React.createElement('span', null, 'Render strategy'),
              React.createElement('span', null, 'client recovery')
            ),
            React.createElement(
              'div',
              { className: 'csr-shell-row' },
              React.createElement('span', null, 'Next action'),
              React.createElement('span', null, 'retry')
            )
          ),
          React.createElement(
            'button',
            { type: 'button', onClick: () => location.reload() },
            '重新加载'
          )
        )
      )
    )
  );
}

export interface ClientEntryHooks {
  /** Client runtime 启动前调用 —— 适合第三方 SDK 初始化或设置 telemetry user，不负责常规第一方上报 */
  beforeStart?: (ctx: ClientEntryHookContext) => void | Promise<void>;
  /** 客户端导航发生时调用；第一方 page_view 已自动上报，这里只做业务补充或第三方 breadcrumb */
  onNavigate?: (url: URL, ctx: ClientEntryHookContext) => void;
  /** Server Action 调用失败时调用；第一方错误已自动上报，这里只做业务补充或第三方 breadcrumb */
  onActionError?: (error: unknown, actionId: string, ctx: ClientEntryHookContext) => void;
  /**
   * 浏览器 telemetry。engine 接管启动、导航和 Server Action 失败这些生命周期点；
   * 具体上报只通过 ssr.config.ts runtime.telemetry 里的 endpoint。
   * engine 不 import `@app/analytics` / `@app/error-reporting`；
   * 这两个独立 SDK 只给非 engine 应用或业务自定义接入使用。
   */
  telemetry?: false | BrowserObservabilityOptions;
  /**
   * 开发态渲染检查器。默认启用；业务如需完全隐藏可在 src/entry.tsx 返回
   * `{ devInspector: false }`。
   */
  devInspector?: boolean;
}

export type ClientEntryTelemetryApi = Pick<
  BrowserObservabilityHandle,
  'track' | 'capture' | 'measure' | 'page' | 'setUser' | 'flush'
>;

export interface ClientEntryHookContext {
  telemetry: ClientEntryTelemetryApi;
}

export function defineClientEntry(hooks: ClientEntryHooks = {}): void {
  void main(hooks);
}

async function main(hooks: ClientEntryHooks): Promise<void> {
  const localeLinks = installLocaleLinks();
  if (import.meta.env.DEV) {
    const registry = getOrCreateDevStyleRegistry(document, {
      onRscCommit: completeDevStyleNavigation,
    });
    registerDevStyleRegistry(registry);
  }

  const observability = hooks.telemetry ? await installBrowserObservability(hooks.telemetry) : null;
  const hookContext = createHookContext(observability);

  if (hooks.beforeStart) await hooks.beforeStart(hookContext);

  const installInspector = () => {
    if (hooks.devInspector === false) return;
    try {
      installDevRenderInspector();
    } catch {
      /* dev inspector 不能阻断业务客户端启动 */
    }
  };

  // Inspector 必须先于 RSC 反序列化和 hydrateRoot 安装：
  // 首屏 RSC / hydration / dynamic import 任一环节失败时，开发者仍能看到真实渲染模式。
  installInspector();

  function schedulePostCommitInspectorInstall(): void {
    if (hooks.devInspector === false) return;
    const installAfterCommit = () => {
      installInspector();
      window.setTimeout(installInspector, 0);
      window.setTimeout(installInspector, 50);
    };

    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(installAfterCommit);
      return;
    }

    window.setTimeout(installAfterCommit, 0);
  }

  const navigationRequests = createNavigationRequestLifecycle();
  let finishPendingNavigation: (() => void) | undefined;
  function startNavigation(onNavigation: (finishNavigation?: () => void) => void): () => void {
    const stop = listenNavigation(
      finish => {
        const commit = () => {
          if (finishPendingNavigation === commit) finishPendingNavigation = undefined;
          finish?.();
        };
        finishPendingNavigation = commit;
        onNavigation(commit);
      },
      hooks.onNavigate,
      observability,
      hookContext
    );
    localeLinks.connect();
    return () => {
      localeLinks.disconnect();
      stop();
    };
  }

  function mountRscShellFallback(): void {
    document.body.classList.remove('csr-shell-body');
    document.body.removeAttribute('style');

    let setPayload: (v: DefaultRscPayloadState) => void = () => {};

    async function fetchRscPayload(finishNavigation?: () => void): Promise<void> {
      await navigationRequests.run(async signal => {
        await runWithDevStyleNavigation(
          async generation => {
            const renderRequest = createRscRenderRequest(
              window.location.href,
              undefined,
              devStyleRequestOptions(generation)
            );
            return fetchRscResponse(new Request(renderRequest, { signal }));
          },
          ({ payload, response, requestedUrl, styleIds }, generation) => {
            signal.throwIfAborted();
            syncBrowserUrlToFinalRedirect(response, requestedUrl);
            setClientI18n(decodeFlightIntl(payload.intl));
            setPayload(createPayloadState(payload, generation, styleIds, finishNavigation));
          },
          async (result, generation) => {
            signal.throwIfAborted();
            await prepareFetchedDevStyles(result, generation);
            signal.throwIfAborted();
          }
        );
      });
    }

    function RscShellRoot(): React.ReactNode {
      const [payloadState, setPayload_] = React.useState<DefaultRscPayloadState | null>(null);
      const [failed, setFailed] = React.useState(false);

      React.useEffect(() => {
        setPayload = state => transitionPayload(setPayload_, state);
      }, [setPayload_]);

      React.useEffect(() => {
        fetchRscPayload().catch(() => setFailed(true));
        return startNavigation(finishNavigation => {
          setFailed(false);
          fetchRscPayload(finishNavigation).catch(() => setFailed(true));
        });
      }, []);

      if (failed) return React.createElement(CsrShellFallback);
      if (!payloadState) {
        return React.createElement(
          'html',
          { lang: 'zh-CN' },
          React.createElement(
            'body',
            null,
            React.createElement('div', { className: 'csr-shell-page' }, '加载中…')
          )
        );
      }
      return <PayloadRoot {...payloadState} />;
    }

    setServerCallback(async (id: string, args: unknown[]) => {
      const result = await runWithDevStyleNavigation(
        async generation => {
          const temporaryReferences = createTemporaryReferenceSet();
          const renderRequest = createRscRenderRequest(
            window.location.href,
            {
              id,
              body: await encodeReply(args, { temporaryReferences }),
            },
            devStyleRequestOptions(generation)
          );
          return fetchRscResponse(renderRequest, temporaryReferences);
        },
        ({ payload, styleIds }, generation) => {
          setClientI18n(decodeFlightIntl(payload.intl));
          setPayload(createPayloadState(payload, generation, styleIds));
          return payload;
        },
        prepareFetchedDevStyles
      );
      const payload =
        result.status === 'superseded' ? result.operationValue?.payload : result.value;
      if (!payload) return undefined;
      const { ok, data } = payload.returnValue!;
      if (!ok) {
        captureActionError(observability, data, id);
        if (hooks.onActionError) {
          try {
            hooks.onActionError(data, id, hookContext);
          } catch {
            /* hook 抛错不影响主流程 */
          }
        }
        throw data;
      }
      return data;
    });

    createRoot(document as unknown as Element).render(
      React.createElement(
        React.StrictMode,
        null,
        React.createElement(GlobalErrorBoundary, null, React.createElement(RscShellRoot))
      )
    );
    schedulePostCommitInspectorInstall();
  }

  // SPA fallback：浏览器加载 dist/spa/index.html 触发，由部署层（Nginx/CDN）在 SSR 5xx 时切入
  if ((globalThis as { __SPA_MODE__?: boolean }).__SPA_MODE__) {
    mountRscShellFallback();
    installInspector();
    return;
  }

  // SSR 渲染抛异常的 csr-shell 兜底分支（与 __SPA_MODE__ 不同：这是 SSR 半死状态）
  if ('__NO_HYDRATE' in globalThis) {
    mountRscShellFallback();
    installInspector();
    return;
  }

  let setPayload: (v: DefaultRscPayloadState) => void = () => {};
  const initialPayload = await createFromReadableStream<DefaultRscPayload>(rscStream);
  setClientI18n(decodeFlightIntl(initialPayload.intl));
  const initialStyleIds = import.meta.env.DEV ? await preparePayloadDevStyles(0) : [];
  const initialPayloadState = createPayloadState(
    initialPayload,
    import.meta.env.DEV ? 0 : undefined,
    initialStyleIds
  );

  function BrowserRoot(): React.ReactNode {
    const [payloadState, setPayload_] = React.useState<DefaultRscPayloadState>(initialPayloadState);
    React.useEffect(() => {
      setPayload = state => transitionPayload(setPayload_, state);
    }, [setPayload_]);
    React.useEffect(() => {
      const onNavigation = import.meta.env.DEV
        ? (finishNavigation?: () => void) =>
            observeDevNavigationFailure(fetchRscPayload(finishNavigation))
        : (finishNavigation?: () => void) => {
            const requestedUrl = window.location.href;
            void fetchRscPayload(finishNavigation).catch(error => {
              console.error('RSC navigation failed; falling back to document navigation', error);
              if (window.location.href === requestedUrl) window.location.assign(requestedUrl);
            });
          };
      return startNavigation(onNavigation);
    }, []);
    return <PayloadRoot {...payloadState} />;
  }

  async function fetchRscPayload(finishNavigation?: () => void): Promise<void> {
    await navigationRequests.run(async signal => {
      await runWithDevStyleNavigation(
        async generation => {
          const renderRequest = createRscRenderRequest(
            window.location.href,
            undefined,
            devStyleRequestOptions(generation)
          );
          return fetchRscResponse(new Request(renderRequest, { signal }));
        },
        ({ payload, response, requestedUrl, styleIds }, generation) => {
          // Keep every browser mutation behind the generation freshness check.
          signal.throwIfAborted();
          syncBrowserUrlToFinalRedirect(response, requestedUrl);
          setClientI18n(decodeFlightIntl(payload.intl));
          setPayload(createPayloadState(payload, generation, styleIds, finishNavigation));
        },
        async (result, generation) => {
          signal.throwIfAborted();
          await prepareFetchedDevStyles(result, generation);
          signal.throwIfAborted();
        }
      );
    });
  }

  setServerCallback(async (id: string, args: unknown[]) => {
    const result = await runWithDevStyleNavigation(
      async generation => {
        const temporaryReferences = createTemporaryReferenceSet();
        const renderRequest = createRscRenderRequest(
          window.location.href,
          {
            id,
            body: await encodeReply(args, { temporaryReferences }),
          },
          devStyleRequestOptions(generation)
        );
        return fetchRscResponse(renderRequest, temporaryReferences);
      },
      ({ payload, styleIds }, generation) => {
        setClientI18n(decodeFlightIntl(payload.intl));
        setPayload(createPayloadState(payload, generation, styleIds));
        return payload;
      },
      prepareFetchedDevStyles
    );
    const payload = result.status === 'superseded' ? result.operationValue?.payload : result.value;
    if (!payload) return undefined;
    const { ok, data } = payload.returnValue!;
    if (!ok) {
      captureActionError(observability, data, id);
      if (hooks.onActionError) {
        try {
          hooks.onActionError(data, id, hookContext);
        } catch {
          /* hook 抛错不影响主流程 */
        }
      }
      throw data;
    }
    return data;
  });

  const browserRoot = (
    <HydrationShell>
      <BrowserRoot />
    </HydrationShell>
  );

  // Reconcile the app's head without adopting injected nodes. PayloadRoot
  // reapplies metadata after hydration.
  clearInjectedSeo();
  hydrateRoot(document, browserRoot, { formState: initialPayload.formState });
  installInspector();
  schedulePostCommitInspectorInstall();

  if (import.meta.hot) {
    import.meta.hot.on('rsc:update', () => {
      observeDevNavigationFailure(fetchRscPayload(finishPendingNavigation));
    });
  }
}

function observeDevNavigationFailure(operation: Promise<void>): void {
  void operation.catch(error => {
    const reportError = (globalThis as { reportError?: (error: unknown) => void }).reportError;
    if (reportError) reportError(error);
    else console.error(error);
  });
}

function captureActionError(
  observability: BrowserObservabilityHandle | null,
  error: unknown,
  actionId: string
): void {
  try {
    observability?.captureActionError(error, actionId);
  } catch {
    /* observability hook 抛错不影响 Server Action 语义 */
  }
}

function listenNavigation(
  onNavigation: (finishNavigation?: () => void) => void,
  onNavigateHook?: (url: URL, ctx: ClientEntryHookContext) => void,
  observability?: BrowserObservabilityHandle | null,
  hookContext: ClientEntryHookContext = createHookContext(null)
): () => void {
  const scroll = createNavigationScroll();
  let previousUrl = window.location.href;
  const fire = (kind: HistoryChange) => {
    const nextUrl = window.location.href;
    const needsPayload = isRscNavigation(nextUrl, previousUrl);
    previousUrl = nextUrl;
    const finishNavigation = scroll.changed(kind, needsPayload);
    if (!needsPayload) return;
    onNavigation(finishNavigation);
    const url = new URL(window.location.href);
    try {
      observability?.page(url);
    } catch {
      /* observability hook 抛错不影响导航 */
    }
    if (onNavigateHook) {
      try {
        onNavigateHook(url, hookContext);
      } catch {
        /* hook 抛错不影响主流程 */
      }
    }
  };

  function onPopState() {
    scroll.save();
    fire('traverse');
  }
  function onHashChange() {
    if (previousUrl !== window.location.href) fire('hash');
  }
  window.addEventListener('popstate', onPopState);
  window.addEventListener('hashchange', onHashChange);

  const oldPushState = window.history.pushState;
  window.history.pushState = function (...args) {
    scroll.save();
    args[0] = historyStateWithScrollEntry(args[0], false);
    const res = oldPushState.apply(this, args);
    if (isInternalNavigationHistoryMutation()) previousUrl = window.location.href;
    else fire('push');
    return res;
  };

  const oldReplaceState = window.history.replaceState;
  window.history.replaceState = function (...args) {
    scroll.save();
    args[0] = historyStateWithScrollEntry(args[0], true);
    const res = oldReplaceState.apply(this, args);
    if (isInternalNavigationHistoryMutation()) {
      previousUrl = window.location.href;
      scroll.changed('replace', false);
    } else fire('replace');
    return res;
  };

  function isInternalLink(link: HTMLAnchorElement): boolean {
    return !!(
      link.href &&
      (!link.target || link.target === '_self') &&
      link.origin === location.origin &&
      !link.hasAttribute('download') &&
      isRscNavigation(link.href, location.href)
    );
  }

  function onClick(e: MouseEvent) {
    const target = e.target;
    if (!(target instanceof Element)) return;
    const link = target.closest('a');
    if (!(link instanceof HTMLAnchorElement) || !isPrimaryLinkClick(e)) return;
    scroll.save();
    if (!isInternalLink(link)) return;
    e.preventDefault();
    pushLinkNavigation(link.href);
  }
  document.addEventListener('click', onClick);

  // ─── 链接预取（hover / viewport intersect 触发预取 _.rsc）─────────
  // 复用浏览器的 RSC fetch 缓存，导航时立即命中而不是再发请求
  // 减少 50–150ms 客户端导航延迟，对应 next/link 的 prefetch 默认行为
  // 视口预取有硬上限：列表页/首页可能一次渲染几十个链接，不能把低优先级预取消耗成
  // 大量真实 RSC 请求，进而挤占用户交互和应用层限流配额。
  const maxViewportPrefetches = 12;
  let viewportPrefetches = 0;
  const fetchPrefetch = createPrefetcher(url => fetch(url, { priority: 'low' } as RequestInit));

  function shouldPrefetch(link: HTMLAnchorElement, reason: 'intent' | 'viewport'): boolean {
    const connection = (navigator as Navigator & { connection?: PrefetchConnection }).connection;
    return (
      isInternalLink(link) &&
      canPrefetch(link.href, location.href, link.dataset.prefetch, reason, connection)
    );
  }

  function prefetch(link: HTMLAnchorElement, reason: 'intent' | 'viewport'): void {
    if (!shouldPrefetch(link, reason)) return;
    if (reason === 'viewport') {
      if (viewportPrefetches >= maxViewportPrefetches) return;
      viewportPrefetches += 1;
    }
    void fetchPrefetch(link.href);
  }

  function onPointerEnter(e: Event) {
    const target = e.target;
    if (!(target instanceof Element)) return;
    const link = target.closest('a');
    if (link && link instanceof HTMLAnchorElement) {
      prefetch(link, 'intent');
    }
  }
  document.addEventListener('pointerenter', onPointerEnter, { capture: true });
  document.addEventListener('focusin', onPointerEnter);

  // viewport 内可见时预取 —— 用 IntersectionObserver 监视所有内部链接
  let observer: IntersectionObserver | null = null;
  let mutationObserver: MutationObserver | null = null;
  if (typeof IntersectionObserver !== 'undefined') {
    observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (entry.isIntersecting && entry.target instanceof HTMLAnchorElement) {
            prefetch(entry.target, 'viewport');
            observer!.unobserve(entry.target);
          }
        }
      },
      { rootMargin: '200px' }
    );
    // 初始扫描 + MutationObserver 跟踪后续 DOM 变化
    const scan = (root: ParentNode) => {
      if (root instanceof HTMLAnchorElement && shouldPrefetch(root, 'viewport'))
        observer!.observe(root);
      root.querySelectorAll('a').forEach(a => {
        if (a instanceof HTMLAnchorElement && shouldPrefetch(a, 'viewport')) observer!.observe(a);
      });
    };
    scan(document);
    mutationObserver = new MutationObserver(records => {
      for (const r of records) {
        r.addedNodes.forEach(n => {
          if (n instanceof Element) scan(n);
        });
      }
    });
    mutationObserver.observe(document.body, { childList: true, subtree: true });
  }

  return () => {
    document.removeEventListener('click', onClick);
    document.removeEventListener('pointerenter', onPointerEnter, { capture: true });
    document.removeEventListener('focusin', onPointerEnter);
    observer?.disconnect();
    mutationObserver?.disconnect();
    window.removeEventListener('popstate', onPopState);
    window.removeEventListener('hashchange', onHashChange);
    scroll.dispose();
    window.history.pushState = oldPushState;
    window.history.replaceState = oldReplaceState;
  };
}

function createHookContext(
  observability: BrowserObservabilityHandle | null
): ClientEntryHookContext {
  return {
    telemetry: observability
      ? {
          track: observability.track.bind(observability),
          capture: observability.capture.bind(observability),
          measure: observability.measure.bind(observability),
          page: observability.page.bind(observability),
          setUser: observability.setUser.bind(observability),
          flush: observability.flush.bind(observability),
        }
      : NOOP_TELEMETRY,
  };
}

const NOOP_TELEMETRY: ClientEntryTelemetryApi = {
  track() {},
  capture() {},
  measure() {},
  page() {},
  setUser() {},
  flush() {},
};
