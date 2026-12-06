/**
 * Browser observability bridge.
 *
 * isr-engine owns the browser lifecycle points: app boot, page navigation,
 * Web Vitals, global browser errors and Server Action failures. It deliberately
 * does not import a vendor SDK or a project-specific SDK. The only integration
 * contract is HTTP endpoints resolved from ssr.config.ts runtime.telemetry.
 * Rendering, hydration and navigation must never depend on observability.
 */

import {
  __clearBrowserTelemetryHandle,
  __setBrowserTelemetryHandle,
  type TelemetryCaptureOptions,
  type TelemetryEventOptions,
  type TelemetryMeasureOptions,
  type TelemetryRuntimeHandle,
} from '../../runtime/telemetry';
import { describeLcp } from './lcpAttribution';

export interface BrowserObservabilityUser {
  id?: string;
  tenantId?: string;
  segment?: string;
  traits?: Record<string, unknown>;
}

export interface BrowserAnalyticsOptions {
  endpoint?: string;
  sampleRate?: number;
  batchSize?: number;
  flushIntervalMs?: number;
  maxQueueSize?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  webVitals?: boolean;
  trackInitialPage?: boolean;
  trackPresence?: boolean;
}

export interface BrowserErrorReportingOptions {
  endpoint?: string;
  sampleRate?: number;
  batchSize?: number;
  flushIntervalMs?: number;
  maxQueueSize?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  captureResourceErrors?: boolean;
  /**
   * 当错误来源 / 堆栈匹配下面的正则之一时，丢弃不上报。
   *
   * 默认会过滤 dev-runtime 噪声（@vite/client、react-refresh、HMR ping
   * 等），避免开发态 WebSocket 重连时刷出的 "send was called before
   * connect" 这类错误把 admin observability 通道刷爆。
   *
   * 业务可以在这里追加自己的过滤规则；传 `false` 关掉所有过滤（不推荐）。
   */
  ignoreSourcePatterns?: RegExp[] | false;
}

/** Dev-runtime 噪声 —— 由开发工具链自身产生的错误，并非业务问题。
 * Sentry 风格 inbound filter，industry-standard。 */
const DEFAULT_IGNORE_SOURCE_PATTERNS: RegExp[] = [
  /@vite\/client/,
  /@react-refresh/,
  /__vite_ping/,
  /webpack-internal:\/\//,
  /webpack-hmr/,
  // Chrome extensions
  /^chrome-extension:\/\//,
  /^moz-extension:\/\//,
  /^safari-extension:\/\//,
];

export interface BrowserObservabilityOptions {
  app: string;
  release?: string;
  environment?: string;
  user?: BrowserObservabilityUser;
  includeQueryString?: boolean;
  analytics?: false | BrowserAnalyticsOptions;
  errorReporting?: false | BrowserErrorReportingOptions;
}

export interface BrowserObservabilityHandle {
  track(name: string, properties?: Record<string, unknown>, options?: TelemetryEventOptions): void;
  capture(error: unknown, context?: TelemetryCaptureOptions): void;
  measure(name: string, value: number, options?: TelemetryMeasureOptions): void;
  page(url?: URL | string): void;
  captureActionError(error: unknown, actionId: string): void;
  setUser(user: BrowserObservabilityUser | null): void;
  flush(): Promise<void> | void;
  shutdown(): void;
}

interface AnalyticsClientLike {
  track(name: string, properties?: Record<string, unknown>, options?: TelemetryEventOptions): void;
  page(path?: string, options?: Record<string, unknown>): void;
  measure(name: string, value: number, options?: TelemetryMeasureOptions): void;
  installWebVitals?(): () => void;
  flush?(): Promise<void> | void;
  shutdown?(): void;
}

interface ErrorReporterLike {
  captureException(error: unknown, context?: TelemetryCaptureOptions): void;
  flush?(): Promise<void> | void;
  shutdown?(): void;
  installGlobalHandlers?(options?: Record<string, unknown>): () => void;
}

interface BrowserIdentity {
  sessionId: string;
  anonymousId: string;
}

export async function installBrowserObservability(
  options: BrowserObservabilityOptions
): Promise<BrowserObservabilityHandle> {
  const cleanups: Array<() => void> = [];
  let currentUser: BrowserObservabilityUser | undefined = options.user;
  const getUser = () => currentUser;
  let identity: BrowserIdentity | null = null;
  const getIdentity = () => (identity ??= readBrowserIdentity());
  const analytics =
    options.analytics === false
      ? null
      : createEndpointAnalyticsClient(options, getIdentity, getUser);
  const errorReporter =
    options.errorReporting === false
      ? null
      : createEndpointErrorReporter(options, getIdentity, getUser);

  if (
    analytics &&
    options.analytics !== false &&
    options.analytics?.webVitals &&
    typeof analytics.installWebVitals === 'function'
  ) {
    cleanups.push(analytics.installWebVitals());
  }

  if (analytics && options.analytics !== false && options.analytics?.trackInitialPage !== false) {
    analytics.page();
  }

  if (analytics && options.analytics && options.analytics.trackPresence && isBrowser()) {
    const reportPresence = () => {
      if (document.visibilityState === 'visible') {
        analytics.track('presence', browserDeviceProperties());
      }
    };
    const timer = window.setInterval(reportPresence, 60_000);
    document.addEventListener('visibilitychange', reportPresence);
    cleanups.push(() => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', reportPresence);
    });
  }

  const globalCleanup = errorReporter?.installGlobalHandlers?.({
    captureResourceErrors:
      options.errorReporting !== false ? options.errorReporting?.captureResourceErrors : undefined,
  });
  if (globalCleanup) {
    cleanups.push(globalCleanup);
  }

  const handle: BrowserObservabilityHandle & TelemetryRuntimeHandle = {
    track(name, properties, trackOptions) {
      analytics?.track(name, properties, trackOptions);
    },
    capture(error, context) {
      errorReporter?.captureException(error, context);
    },
    measure(name, value, measureOptions) {
      analytics?.measure(name, value, measureOptions);
    },
    page(url) {
      if (!analytics) return;
      analytics.page(
        typeof url === 'string'
          ? sanitizeUrl(url, options.includeQueryString)
          : url
            ? toPagePath(url, options.includeQueryString)
            : undefined
      );
    },
    captureActionError(error, actionId) {
      errorReporter?.captureException(error, {
        source: 'server-action',
        tags: { actionId },
      });
    },
    setUser(user) {
      currentUser = user ?? undefined;
    },
    flush() {
      return Promise.all([analytics?.flush?.(), errorReporter?.flush?.()]).then(() => undefined);
    },
    shutdown() {
      __clearBrowserTelemetryHandle(handle);
      for (const cleanup of cleanups.splice(0)) {
        cleanup();
      }
      analytics?.shutdown?.();
      errorReporter?.shutdown?.();
    },
  };
  __setBrowserTelemetryHandle(handle);
  return handle;
}

function toPagePath(url: URL, includeQueryString?: boolean): string {
  return includeQueryString ? `${url.pathname}${url.search}` : url.pathname;
}

function createEndpointAnalyticsClient(
  options: BrowserObservabilityOptions,
  getIdentity: () => BrowserIdentity | null,
  getUser: () => BrowserObservabilityUser | undefined
): AnalyticsClientLike | null {
  const analyticsOptions = options.analytics === false ? undefined : options.analytics;
  const endpoint = analyticsOptions?.endpoint;
  if (!endpoint) return null;

  const base = createEndpointQueue(
    options,
    getIdentity,
    {
      endpoint,
      batchSize: analyticsOptions?.batchSize ?? 20,
      flushIntervalMs: analyticsOptions?.flushIntervalMs ?? 3000,
      maxQueueSize: analyticsOptions?.maxQueueSize ?? 500,
      retryBaseDelayMs: analyticsOptions?.retryBaseDelayMs ?? 1000,
      retryMaxDelayMs: analyticsOptions?.retryMaxDelayMs ?? 30000,
      sampleRate: analyticsOptions?.sampleRate ?? 1,
      key: 'isr_engine_builtin_analytics',
    },
    getUser
  );
  if (!base) return null;

  return {
    track(name, properties, trackOptions) {
      base.enqueue({
        name,
        properties: properties ?? {},
        tags: normalizeTags(trackOptions?.tags),
      });
    },
    page(path) {
      base.enqueue({
        name: 'page_view',
        properties: {
          path: path ?? currentPath(options.includeQueryString),
          title: isBrowser() && typeof document.title === 'string' ? document.title : undefined,
          referrer:
            isBrowser() && typeof document.referrer === 'string' ? document.referrer : undefined,
          ...browserDeviceProperties(),
        },
      });
    },
    measure(name, value, measureOptions) {
      if (!Number.isFinite(value)) return;
      base.enqueue({
        name: 'metric',
        properties: {
          metric: name,
          value,
          unit: measureOptions?.unit,
          ...(measureOptions?.properties ?? {}),
        },
        tags: normalizeTags(measureOptions?.tags),
      });
    },
    installWebVitals() {
      return installFallbackWebVitals(base, options.includeQueryString);
    },
    flush() {
      return base.flush();
    },
    shutdown() {
      base.shutdown();
    },
  };
}

function createEndpointErrorReporter(
  options: BrowserObservabilityOptions,
  getIdentity: () => BrowserIdentity | null,
  getUser: () => BrowserObservabilityUser | undefined
): ErrorReporterLike | null {
  const errorOptions = options.errorReporting === false ? undefined : options.errorReporting;
  const endpoint = errorOptions?.endpoint;
  if (!endpoint) return null;

  const base = createEndpointQueue(
    options,
    getIdentity,
    {
      endpoint,
      batchSize: errorOptions?.batchSize ?? 10,
      flushIntervalMs: errorOptions?.flushIntervalMs ?? 3000,
      maxQueueSize: errorOptions?.maxQueueSize ?? 200,
      retryBaseDelayMs: errorOptions?.retryBaseDelayMs ?? 1000,
      retryMaxDelayMs: errorOptions?.retryMaxDelayMs ?? 30000,
      sampleRate: errorOptions?.sampleRate ?? 1,
      key: 'isr_engine_builtin_errors',
    },
    getUser
  );
  if (!base) return null;

  const captureException = (error: unknown, context: TelemetryCaptureOptions = {}) => {
    const normalized = normalizeError(error);
    const pageTraceId =
      typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function'
        ? timingDescription(
            performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming,
            'isrtrace'
          )
        : undefined;
    base.enqueue({
      message: normalized.message,
      name: normalized.name,
      stack: normalized.stack,
      level: typeof context.level === 'string' ? context.level : 'error',
      source: typeof context.source === 'string' ? context.source : undefined,
      tags: normalizeTags({ pageTraceId, ...context.tags }),
      extra: isRecord(context.extra) ? context.extra : undefined,
      fingerprint: Array.isArray(context.fingerprint) ? context.fingerprint : undefined,
    });
  };

  // 解析过滤规则：errorOptions.ignoreSourcePatterns
  //   - undefined / 缺省：用 DEFAULT_IGNORE_SOURCE_PATTERNS（开发噪声 + 浏览器扩展）
  //   - false：关闭过滤（不推荐）
  //   - 自定义数组：与默认合并，业务可以追加而不是替换
  const ignorePatterns = resolveIgnorePatterns(errorOptions?.ignoreSourcePatterns);

  return {
    captureException,
    installGlobalHandlers(globalOptions = {}) {
      if (!isBrowser()) return () => {};
      const captureResourceErrors = globalOptions.captureResourceErrors !== false;
      const onError = (event: ErrorEvent | Event) => {
        if (event instanceof ErrorEvent) {
          if (shouldIgnore(ignorePatterns, event.filename, event.error)) return;
          captureException(event.error ?? event.message, {
            source: event.filename,
            extra: { lineno: event.lineno, colno: event.colno },
          });
          return;
        }
        if (!captureResourceErrors) return;
        const target = event.target;
        if (target instanceof HTMLElement) {
          const url =
            target instanceof HTMLImageElement || target instanceof HTMLScriptElement
              ? target.src
              : target instanceof HTMLLinkElement
                ? target.href
                : undefined;
          if (shouldIgnore(ignorePatterns, url, undefined)) return;
          const source = target.tagName.toLowerCase();
          const rel = target instanceof HTMLLinkElement ? target.rel : undefined;
          const timing = url ? resourceTiming(url, source, rel, event.timeStamp) : undefined;
          const sameOriginTiming = url?.startsWith(`${window.location.origin}/`)
            ? timing
            : undefined;
          const status =
            timing?.responseStatus || Number(timingDescription(sameOriginTiming, 'http'));
          captureException('Resource load failed', {
            level: 'warning',
            source,
            tags: { traceId: timingDescription(sameOriginTiming, 'trace') },
            extra: {
              url: sanitizeUrl(url, options.includeQueryString),
              rel,
              responseStatus: status >= 100 && status <= 599 ? status : undefined,
            },
          });
        }
      };
      const onRejection = (event: PromiseRejectionEvent) => {
        const reason: unknown = event.reason;
        if (shouldIgnore(ignorePatterns, undefined, reason)) return;
        captureException(reason, {
          source: 'unhandledrejection',
          extra: {
            rejectionReasonType: isErrorValue(reason)
              ? 'error'
              : reason === null
                ? 'null'
                : typeof reason,
          },
        });
      };
      window.addEventListener('error', onError, true);
      window.addEventListener('unhandledrejection', onRejection);
      return () => {
        window.removeEventListener('error', onError, true);
        window.removeEventListener('unhandledrejection', onRejection);
      };
    },
    flush() {
      return base.flush();
    },
    shutdown() {
      base.shutdown();
    },
  };
}

function timingDescription(
  timing: PerformanceResourceTiming | undefined,
  name: string
): string | undefined {
  return timing?.serverTiming?.find(metric => metric.name === name)?.description || undefined;
}

function resourceTiming(
  url: string,
  source: string,
  rel: string | undefined,
  errorAt: number
): PerformanceResourceTiming | undefined {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByName !== 'function')
    return undefined;
  // Chromium's module loader and speculative preload scanner can classify the
  // request as script or other, even though the error target is a link element.
  const modulePreload =
    source === 'link' && rel?.toLowerCase().split(/\s+/).includes('modulepreload');
  // Old loads of the same URL cannot explain this event.
  return (performance.getEntriesByName(url, 'resource') as PerformanceResourceTiming[])
    .reverse()
    .find(
      entry =>
        (entry.initiatorType === source ||
          (modulePreload &&
            (entry.initiatorType === 'script' || entry.initiatorType === 'other'))) &&
        entry.responseEnd > 0 &&
        entry.responseEnd <= errorAt &&
        errorAt - entry.responseEnd <= 1000
    );
}

interface FallbackBaseOptions {
  endpoint: string;
  batchSize: number;
  flushIntervalMs: number;
  maxQueueSize: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  sampleRate: number;
  key: string;
}

interface FallbackPayload {
  name?: string;
  message?: string;
  [key: string]: unknown;
}

function createEndpointQueue(
  options: BrowserObservabilityOptions,
  getIdentity: () => BrowserIdentity | null,
  baseOptions: FallbackBaseOptions,
  getUser: () => BrowserObservabilityUser | undefined
) {
  const identity = getIdentity();
  if (!identity) return null;
  const queue: FallbackPayload[] = [];
  let timer: number | null = null;
  let retryTimer: number | null = null;
  let inFlight = false;
  let consecutiveFailures = 0;
  let disposeLifecycleListeners: (() => void) | null = null;

  const flush = async (flushOptions: { beacon?: boolean } = {}) => {
    if (queue.length === 0) return;
    if (!flushOptions.beacon && (inFlight || retryTimer !== null)) return;
    const payloads = queue.splice(0);
    const isError = baseOptions.key.includes('errors');
    const body = JSON.stringify({
      app: options.app,
      sentAt: Date.now(),
      [isError ? 'reports' : 'events']: payloads,
    });
    let shouldDrainAfterSuccess = false;
    inFlight = true;
    try {
      await postJson(baseOptions.endpoint, body, flushOptions.beacon);
      consecutiveFailures = 0;
      shouldDrainAfterSuccess = !flushOptions.beacon && queue.length >= baseOptions.batchSize;
      if (queue.length === 0) {
        clearRetryTimer();
      }
    } catch {
      queue.unshift(...payloads);
      queue.splice(baseOptions.maxQueueSize);
      consecutiveFailures += 1;
      scheduleRetry();
    } finally {
      inFlight = false;
      if (shouldDrainAfterSuccess) void flush();
    }
  };

  const enqueue = (payload: FallbackPayload) => {
    if (baseOptions.sampleRate <= 0) return;
    if (baseOptions.sampleRate < 1 && Math.random() > baseOptions.sampleRate) return;
    const id = createId(baseOptions.key.includes('errors') ? 'err' : 'evt');
    if (!id) return;

    queue.push({
      id,
      app: options.app,
      ts: Date.now(),
      release: options.release,
      environment: options.environment,
      ...identity,
      user: getUser(),
      url: currentPath(options.includeQueryString),
      ...payload,
    });
    if (queue.length > baseOptions.maxQueueSize) {
      queue.splice(0, queue.length - baseOptions.maxQueueSize);
    }
    if (queue.length >= baseOptions.batchSize) void flush();
  };

  const shutdown = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    clearRetryTimer();
    disposeLifecycleListeners?.();
    disposeLifecycleListeners = null;
    void flush({ beacon: true });
  };

  const scheduleRetry = () => {
    if (!isBrowser() || retryTimer !== null || queue.length === 0) return;
    const base = Math.max(100, baseOptions.retryBaseDelayMs);
    const max = Math.max(base, baseOptions.retryMaxDelayMs);
    const backoff = Math.min(max, base * 2 ** Math.max(0, consecutiveFailures - 1));
    const jitter = Math.floor(backoff * 0.2 * Math.random());
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      void flush();
    }, backoff + jitter);
  };

  const clearRetryTimer = () => {
    if (retryTimer !== null && isBrowser()) {
      window.clearTimeout(retryTimer);
    }
    retryTimer = null;
  };

  if (isBrowser()) {
    if (baseOptions.flushIntervalMs > 0) {
      timer = window.setInterval(() => void flush(), baseOptions.flushIntervalMs);
    }
    const flushOnPageHide = () => void flush({ beacon: true });
    const onHidden = () => {
      if (document.visibilityState === 'hidden') void flush({ beacon: true });
    };
    const onOnline = () => void flush();
    window.addEventListener('pagehide', flushOnPageHide);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onHidden);
    disposeLifecycleListeners = () => {
      window.removeEventListener('pagehide', flushOnPageHide);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onHidden);
    };
  }

  return { enqueue, flush, shutdown };
}

function installFallbackWebVitals(
  base: NonNullable<ReturnType<typeof createEndpointQueue>>,
  includeQueryString?: boolean
): () => void {
  if (!isBrowser() || typeof PerformanceObserver === 'undefined') return () => {};
  const cleanups: Array<() => void> = [];
  const nav = performance.getEntriesByType('navigation')[0] as
    PerformanceNavigationTiming | undefined;
  const originalPage = new URL(nav?.name || window.location.href, window.location.href);
  const documentPath = toPagePath(originalPage, includeQueryString);
  const documentHref = `${originalPage.origin}${documentPath}`;
  let cls = 0;
  let fcp: number | undefined;
  let lcpEntry: Parameters<typeof describeLcp>[0] | undefined;
  let lcpReported = false;
  let inp = 0;
  let inpEntry: (PerformanceEntry & Record<string, unknown>) | undefined;

  const observe = (
    type: string,
    callback: (entry: PerformanceEntry & Record<string, unknown>) => void,
    options: Record<string, unknown> = {}
  ) => {
    try {
      const observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          callback(entry as PerformanceEntry & Record<string, unknown>);
        }
      });
      observer.observe({ type, buffered: true, ...options });
      cleanups.push(() => observer.disconnect());
      return observer;
    } catch {
      /* Unsupported metric. */
    }
  };

  observe('paint', entry => {
    if (entry.name === 'first-contentful-paint') {
      fcp = entry.startTime;
      base.enqueue({
        name: 'web_vital',
        properties: createWebVitalPayload('FCP', entry.startTime, includeQueryString, entry),
      });
    }
  });
  const recordLcp = (entry: Parameters<typeof describeLcp>[0]) => {
    if (!lcpReported && entry.startTime > 0) lcpEntry = entry;
  };
  const lcpObserver = observe('largest-contentful-paint', recordLcp);
  observe('layout-shift', entry => {
    if (entry.hadRecentInput !== true && typeof entry.value === 'number') {
      cls += entry.value;
    }
  });
  observe(
    'event',
    entry => {
      if (
        typeof entry.duration === 'number' &&
        typeof entry.interactionId === 'number' &&
        entry.interactionId > 0
      ) {
        if (entry.duration >= inp) {
          inp = entry.duration;
          inpEntry = entry;
        }
      }
    },
    { durationThreshold: 40 }
  );

  const flushFinalVitals = () => {
    // The final candidate may still be queued when the document becomes hidden.
    for (const entry of lcpObserver?.takeRecords?.() ?? []) recordLcp(entry);
    if (lcpEntry && !lcpReported) {
      lcpReported = true;
      lcpObserver?.disconnect();
      base.enqueue({
        name: 'web_vital',
        url: documentPath,
        properties: {
          ...createWebVitalPayload('LCP', lcpEntry.startTime, includeQueryString),
          path: documentPath,
          href: documentHref,
          lcpAttribution: describeLcp(
            lcpEntry,
            nav,
            fcp,
            performance.getEntriesByType('resource') as PerformanceResourceTiming[]
          ),
        },
      });
    }
    if (inp > 0) {
      base.enqueue({
        name: 'web_vital',
        properties: createWebVitalPayload('INP', inp, includeQueryString, inpEntry),
      });
    }
    if (cls > 0) {
      base.enqueue({
        name: 'web_vital',
        properties: createWebVitalPayload('CLS', cls, includeQueryString),
      });
    }
    void base.flush({ beacon: true });
  };

  if (nav) {
    base.enqueue({
      name: 'web_vital',
      properties: createWebVitalPayload(
        'TTFB',
        nav.responseStart,
        includeQueryString,
        nav as unknown as PerformanceEntry & Record<string, unknown>
      ),
    });
  }

  const flushIfHidden = () => {
    if (document.visibilityState === 'hidden') flushFinalVitals();
  };
  window.addEventListener('pagehide', flushFinalVitals);
  document.addEventListener('visibilitychange', flushIfHidden);
  cleanups.push(() => {
    window.removeEventListener('pagehide', flushFinalVitals);
    document.removeEventListener('visibilitychange', flushIfHidden);
  });
  return () => cleanups.splice(0).forEach(cleanup => cleanup());
}

type WebVitalName = 'CLS' | 'FCP' | 'INP' | 'LCP' | 'TTFB';

function createWebVitalPayload(
  name: WebVitalName,
  value: number,
  includeQueryString?: boolean,
  entry?: PerformanceEntry & Record<string, unknown>
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    name,
    value,
    href: currentHref(includeQueryString),
    path: currentPath(includeQueryString),
    route: currentRoute(),
    title: isBrowser() && typeof document.title === 'string' ? document.title : undefined,
    navigationType: currentNavigationType(),
    visibilityState:
      isBrowser() && typeof document.visibilityState === 'string'
        ? document.visibilityState
        : undefined,
    device: currentDevice(),
    viewport: currentViewport(),
    connection: currentConnection(),
    entryType: entry?.entryType,
    startTime: typeof entry?.startTime === 'number' ? entry.startTime : undefined,
  };
  const target = pickPerformanceTarget(entry);
  if (target) payload.target = target;
  if (typeof entry?.interactionId === 'number') payload.interactionId = entry.interactionId;
  return payload;
}

async function postJson(endpoint: string, body: string, beacon?: boolean): Promise<void> {
  if (beacon && isBrowser() && typeof navigator.sendBeacon === 'function') {
    const payload =
      typeof Blob !== 'undefined' ? new Blob([body], { type: 'application/json' }) : body;
    if (navigator.sendBeacon(endpoint, payload)) return;
  }
  if (typeof fetch !== 'function') return;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    keepalive: beacon,
  });
  if (!response.ok) {
    throw new Error(`observability upload failed: ${response.status}`);
  }
}

function currentPath(includeQueryString?: boolean): string {
  if (!isBrowser()) return '/';
  const { pathname, search } = window.location;
  return includeQueryString ? `${pathname}${search}` : pathname;
}

function currentHref(includeQueryString?: boolean): string | undefined {
  if (!isBrowser()) return undefined;
  try {
    const url = new URL(window.location.href);
    return includeQueryString
      ? `${url.origin}${url.pathname}${url.search}`
      : `${url.origin}${url.pathname}`;
  } catch {
    return undefined;
  }
}

function currentRoute(): string | undefined {
  if (!isBrowser()) return undefined;
  const explicit =
    document.documentElement?.getAttribute('data-route') ??
    document.body?.getAttribute('data-route') ??
    undefined;
  if (explicit) return explicit;
  const globalRoute = (window as unknown as { __ISR_ENGINE_ROUTE__?: unknown })
    .__ISR_ENGINE_ROUTE__;
  return typeof globalRoute === 'string' && globalRoute.trim() ? globalRoute : undefined;
}

function currentNavigationType(): string | undefined {
  if (!isBrowser() || typeof performance.getEntriesByType !== 'function') return undefined;
  const nav = performance.getEntriesByType('navigation')[0] as
    PerformanceNavigationTiming | undefined;
  return typeof nav?.type === 'string' ? nav.type : undefined;
}

function browserDeviceProperties(): Record<string, string | undefined> {
  return { device: currentDevice(), viewport: currentViewport() };
}

function currentDevice(): string | undefined {
  if (!isBrowser()) return undefined;
  const uaData = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData;
  if (typeof uaData?.mobile === 'boolean') return uaData.mobile ? 'mobile' : 'desktop';
  const width = window.innerWidth;
  if (width < 768) return 'mobile';
  if (width < 1180) return 'tablet';
  return 'desktop';
}

function currentViewport(): string | undefined {
  if (!isBrowser()) return undefined;
  if (!Number.isFinite(window.innerWidth) || !Number.isFinite(window.innerHeight)) {
    return undefined;
  }
  return `${window.innerWidth}x${window.innerHeight}`;
}

function currentConnection(): string | undefined {
  if (!isBrowser()) return undefined;
  const connection = (
    navigator as Navigator & {
      connection?: { effectiveType?: string; saveData?: boolean };
    }
  ).connection;
  if (!connection?.effectiveType) return undefined;
  return connection.saveData ? `${connection.effectiveType}:save-data` : connection.effectiveType;
}

function pickPerformanceTarget(
  entry: (PerformanceEntry & Record<string, unknown>) | undefined
): string | undefined {
  if (typeof Element === 'undefined') return undefined;
  const target = entry?.target;
  if (!(target instanceof Element)) return undefined;
  return toElementSelector(target);
}

function toElementSelector(element: Element): string {
  const tag = element.tagName.toLowerCase();
  const id = element.id ? `#${cssEscape(element.id)}` : '';
  const testId = element.getAttribute('data-testid');
  if (testId) return `${tag}[data-testid="${cssEscape(testId)}"]`;
  const className =
    typeof element.className === 'string'
      ? element.className
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 2)
          .map(item => `.${cssEscape(item)}`)
          .join('')
      : '';
  return `${tag}${id}${className}` || tag;
}

function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function sanitizeUrl(url: string | undefined, includeQueryString?: boolean): string | undefined {
  if (!url) return undefined;
  if (includeQueryString) return url;
  try {
    const parsed = new URL(url, isBrowser() ? window.location.origin : 'http://localhost');
    return parsed.origin === 'http://localhost' && !/^https?:\/\//i.test(url)
      ? parsed.pathname
      : `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split('?')[0]?.split('#')[0];
  }
}

function isBrowser(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

function createId(prefix: 'runtime' | 'evt' | 'err'): string | null {
  try {
    if (typeof globalThis.crypto?.getRandomValues !== 'function') return null;
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    return `${prefix}_${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`;
  } catch {
    return null;
  }
}

function readOrCreateBrowserId(key: string): string | null {
  if (!isBrowser()) return createId('runtime');
  try {
    const existing = window.localStorage.getItem(key);
    // Older timestamp/Math.random identifiers must not retain the weak generator's output.
    if (existing && /^runtime_[0-9a-f]{32}$/.test(existing)) return existing;
  } catch {
    // Storage can be unavailable in privacy modes; use an ephemeral secure identifier.
  }
  const next = createId('runtime');
  if (!next) return null;
  try {
    window.localStorage.setItem(key, next);
  } catch {
    // Persisting an identifier is optional and must not affect event delivery.
  }
  return next;
}

function readBrowserIdentity(): BrowserIdentity | null {
  // Retain existing analytics identities when the collector starts using them for errors.
  const sessionId = readOrCreateBrowserId('isr_engine_builtin_analytics_session');
  const anonymousId = readOrCreateBrowserId('isr_engine_builtin_analytics_anonymous');
  return sessionId && anonymousId ? { sessionId, anonymousId } : null;
}

/** 解析 ignoreSourcePatterns 选项 —— false 关闭过滤；数组与默认合并；缺省走默认。 */
export function resolveIgnorePatterns(custom: RegExp[] | false | undefined): RegExp[] {
  if (custom === false) return [];
  if (Array.isArray(custom)) return [...DEFAULT_IGNORE_SOURCE_PATTERNS, ...custom];
  return DEFAULT_IGNORE_SOURCE_PATTERNS;
}

/** 判断错误是否来自 dev-runtime 等噪声源。
 * 命中 ignorePatterns 任一 → 丢弃。检查 source URL + error.stack 两条。 */
export function shouldIgnore(
  ignorePatterns: RegExp[],
  source: string | undefined,
  reason: unknown
): boolean {
  if (ignorePatterns.length === 0) return false;
  if (typeof source === 'string') {
    for (const re of ignorePatterns) if (re.test(source)) return true;
  }
  // reason 通常是 Error 实例；其 stack 是字符串。也可能是字符串本身。
  if (reason && typeof reason === 'object' && 'stack' in reason) {
    const stack = (reason as { stack?: unknown }).stack;
    if (typeof stack === 'string') {
      for (const re of ignorePatterns) if (re.test(stack)) return true;
    }
  }
  if (typeof reason === 'string') {
    for (const re of ignorePatterns) if (re.test(reason)) return true;
  }
  return false;
}

function isErrorValue(value: unknown): value is Error | DOMException {
  return (
    value instanceof Error || (typeof DOMException !== 'undefined' && value instanceof DOMException)
  );
}

function normalizeError(error: unknown): { message: string; name?: string; stack?: string } {
  if (isErrorValue(error)) {
    return {
      message: error.message.trim() ? error.message : JSON.stringify(error.message),
      name: error.name,
      stack: 'stack' in error && typeof error.stack === 'string' ? error.stack : undefined,
    };
  }
  if (typeof error === 'string') return { message: error.trim() ? error : JSON.stringify(error) };
  if (typeof error !== 'object')
    return { message: typeof error === 'function' ? '[Function]' : String(error) };
  try {
    return { message: JSON.stringify(error) ?? '[Object]' };
  } catch {
    return { message: '[Object]' };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeTags(
  tags: TelemetryEventOptions['tags'] | undefined
): Record<string, string> | undefined {
  if (!tags) return undefined;
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(tags)) {
    if (value === undefined || value === null) continue;
    normalized[key] = String(value);
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}
