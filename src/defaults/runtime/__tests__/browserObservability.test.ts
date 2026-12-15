import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installBrowserObservability,
  resolveIgnorePatterns,
  shouldIgnore,
} from '../browserObservability';
import { describeLcp } from '../lcpAttribution';
import {
  capture,
  getTelemetry,
  measure,
  setTelemetryUser,
  track,
} from '../../../runtime/telemetry';

describe('installBrowserObservability', () => {
  afterEach(() => {
    getTelemetry()?.shutdown();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('sends opt-in presence only from visible pages and clears its timers on shutdown', async () => {
    vi.useFakeTimers();
    installBrowserGlobals();
    Object.assign(window, { innerWidth: 390, innerHeight: 844 });
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);
    const handle = await installBrowserObservability({
      app: 'test-blog',
      analytics: { endpoint: '/analytics', batchSize: 10, flushIntervalMs: 0, trackPresence: true },
      errorReporting: false,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await handle.flush();
    const events = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string).events;
    expect(events.map((event: { name: string }) => event.name)).toEqual(['page_view', 'presence']);
    expect(events[0].properties).toMatchObject({ device: 'mobile', viewport: '390x844' });
    Object.assign(document, { visibilityState: 'hidden' });
    await vi.advanceTimersByTimeAsync(60_000);
    await handle.flush();
    handle.shutdown();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses cryptographic identifiers and migrates weak persisted browser identifiers', async () => {
    installBrowserGlobals();
    window.localStorage.setItem('isr_engine_builtin_analytics_session', 'runtime_old_random');
    window.localStorage.setItem('isr_engine_builtin_analytics_anonymous', 'runtime_old_random');
    let byte = 0;
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => {
        bytes.fill(++byte);
        return bytes;
      },
    });
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);
    const handle = await installBrowserObservability({
      app: 'secure-ids',
      analytics: { endpoint: '/analytics', batchSize: 1, trackInitialPage: false },
      errorReporting: false,
    });
    handle.track('first');
    await handle.flush();
    const event = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string).events[0];
    expect(event).toMatchObject({
      sessionId: 'runtime_01010101010101010101010101010101',
      anonymousId: 'runtime_02020202020202020202020202020202',
      id: 'evt_03030303030303030303030303030303',
    });
    expect(window.localStorage.getItem('isr_engine_builtin_analytics_session')).toBe(
      event.sessionId
    );
    handle.shutdown();

    const next = await installBrowserObservability({
      app: 'secure-ids',
      analytics: { endpoint: '/analytics', batchSize: 1, trackInitialPage: false },
      errorReporting: false,
    });
    next.track('second');
    await next.flush();
    const nextEvent = JSON.parse(fetchMock.mock.calls[1]?.[1]?.body as string).events[0];
    expect(nextEvent.sessionId).toBe(event.sessionId);
    expect(nextEvent.anonymousId).toBe(event.anonymousId);
    expect(nextEvent.id).toBe('evt_04040404040404040404040404040404');
  });

  it.each([
    undefined,
    {
      getRandomValues() {
        throw new Error('crypto unavailable');
      },
    },
  ])(
    'disables telemetry safely when cryptographic identifiers cannot be created (%j)',
    async crypto => {
      installBrowserGlobals();
      vi.stubGlobal('crypto', crypto);
      const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
      vi.stubGlobal('fetch', fetchMock);
      const handle = await installBrowserObservability({
        app: 'no-crypto',
        analytics: { endpoint: '/analytics', batchSize: 1 },
        errorReporting: { endpoint: '/errors', batchSize: 1 },
      });
      expect(() => {
        handle.track('event');
        handle.page('/next');
        handle.capture(new Error('failed'));
        handle.captureActionError(new Error('action'), 'action');
      }).not.toThrow();
      await handle.flush();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it.each(['link', 'script', 'other'])(
    'correlates a modulepreload failure when resource timing uses initiator %s',
    async initiatorType => {
      const listeners = installBrowserGlobals();
      class HtmlElement {}
      class LinkElement extends HtmlElement {
        tagName = 'LINK';
        rel = 'modulepreload';
        href = 'https://example.com/assets/main.js?preview=secret';
      }
      vi.stubGlobal('ErrorEvent', class {});
      vi.stubGlobal('HTMLElement', HtmlElement);
      vi.stubGlobal('HTMLImageElement', class {});
      vi.stubGlobal('HTMLScriptElement', class {});
      vi.stubGlobal('HTMLLinkElement', LinkElement);
      vi.stubGlobal('performance', {
        getEntriesByType: () => [
          { serverTiming: [{ name: 'isrtrace', description: 'page-trace-1' }] },
        ],
        getEntriesByName: (url: string) => [
          {
            initiatorType,
            responseEnd: 90,
            responseStatus: 0,
            serverTiming: url.includes('main.js')
              ? [
                  { name: 'trace', description: 'resource-trace-1' },
                  { name: 'http', description: '404' },
                ]
              : [],
          },
        ],
      });
      const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
      vi.stubGlobal('fetch', fetchMock);
      const handle = await installBrowserObservability({
        app: 'test-blog',
        analytics: { endpoint: '/analytics', batchSize: 10 },
        errorReporting: { endpoint: '/errors', batchSize: 10 },
      });
      const target = new LinkElement();
      listeners.error({ target, timeStamp: 100 } as unknown as Event);
      listeners.error({
        target: Object.assign(new LinkElement(), { href: 'https://cdn.test/other.js' }),
        timeStamp: 100,
      } as unknown as Event);
      listeners.error({ target, timeStamp: 6000 } as unknown as Event);
      await handle.flush();
      const events = JSON.parse(
        fetchMock.mock.calls.find(([url]) => url === '/analytics')?.[1]?.body as string
      ).events;
      const reports = JSON.parse(
        fetchMock.mock.calls.find(([url]) => url === '/errors')?.[1]?.body as string
      ).reports;
      expect(reports[0]).toMatchObject({
        source: 'link',
        tags: { traceId: 'resource-trace-1', pageTraceId: 'page-trace-1' },
        sessionId: events[0].sessionId,
        anonymousId: events[0].anonymousId,
        extra: {
          url: 'https://example.com/assets/main.js',
          rel: 'modulepreload',
          responseStatus: 404,
        },
      });
      expect(reports[1].extra).not.toHaveProperty('responseStatus');
      expect(reports[2].extra).not.toHaveProperty('responseStatus');
      expect(reports[2].tags).toEqual({ pageTraceId: 'page-trace-1' });
    }
  );

  it('records the exact rejection value type without inventing a stack or losing an empty reason', async () => {
    const listeners = installBrowserGlobals();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);
    const handle = await installBrowserObservability({
      app: 'test-blog',
      errorReporting: { endpoint: '/errors', flushIntervalMs: 0 },
    });
    const textReason = 'Object Not Found Matching Id:2, MethodName:update, ParamCount:4';
    const error = new TypeError('render failed');
    for (const reason of [textReason, error, undefined, '', { code: 'ABORTED' }]) {
      listeners.unhandledrejection({ reason } as PromiseRejectionEvent);
    }
    await handle.flush();
    const { reports } = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
    expect(reports.map((report: { source: string }) => report.source)).toEqual(
      Array(5).fill('unhandledrejection')
    );
    expect(reports[0]).toMatchObject({
      message: textReason,
      extra: { rejectionReasonType: 'string' },
    });
    expect(reports[0]).not.toHaveProperty('stack');
    expect(reports[1]).toMatchObject({
      name: 'TypeError',
      message: error.message,
      stack: error.stack,
      extra: { rejectionReasonType: 'error' },
    });
    expect(reports[2]).toMatchObject({
      message: 'undefined',
      extra: { rejectionReasonType: 'undefined' },
    });
    expect(reports[3]).toMatchObject({
      message: '""',
      extra: { rejectionReasonType: 'string' },
    });
    expect(reports[4]).toMatchObject({
      message: '{"code":"ABORTED"}',
      extra: { rejectionReasonType: 'object' },
    });
  });

  it.each(['access', 'write'])(
    'uses ephemeral cryptographic identifiers when storage %s fails',
    async failure => {
      installBrowserGlobals();
      vi.stubGlobal('crypto', {
        getRandomValues: (bytes: Uint8Array) => {
          bytes.fill(0xab);
          return bytes;
        },
      });
      if (failure === 'access') {
        Object.defineProperty(window, 'localStorage', {
          configurable: true,
          get() {
            throw new Error('storage denied');
          },
        });
      } else {
        window.localStorage.setItem = () => {
          throw new Error('storage write denied');
        };
      }
      const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
      vi.stubGlobal('fetch', fetchMock);
      const handle = await installBrowserObservability({
        app: 'no-storage',
        analytics: { endpoint: '/analytics', batchSize: 1, trackInitialPage: false },
        errorReporting: false,
      });
      handle.track('event');
      await handle.flush();
      expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string).events[0]).toMatchObject({
        sessionId: 'runtime_abababababababababababababababab',
        anonymousId: 'runtime_abababababababababababababababab',
        id: 'evt_abababababababababababababababab',
      });
    }
  );

  it('drops only the event affected by a later cryptographic failure', async () => {
    installBrowserGlobals();
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      bytes.fill(0xcd);
      return bytes;
    });
    vi.stubGlobal('crypto', { getRandomValues });
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);
    const handle = await installBrowserObservability({
      app: 'late-crypto-failure',
      analytics: { endpoint: '/analytics', batchSize: 10, trackInitialPage: false },
      errorReporting: false,
    });
    handle.track('before');
    getRandomValues.mockImplementationOnce(() => {
      throw new Error('crypto failed');
    });
    expect(() => handle.track('dropped')).not.toThrow();
    handle.track('kept');
    await handle.flush();
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string).events).toEqual([
      expect.objectContaining({ name: 'before', id: 'evt_cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' }),
      expect.objectContaining({ name: 'kept', id: 'evt_cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' }),
    ]);
  });

  it('keeps the error queue available when analytics identifier creation fails', async () => {
    installBrowserGlobals();
    const getRandomValues = vi
      .fn((bytes: Uint8Array) => {
        bytes.fill(0xef);
        return bytes;
      })
      .mockImplementationOnce(() => {
        throw new Error('transient crypto failure');
      });
    vi.stubGlobal('crypto', { getRandomValues });
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);
    const handle = await installBrowserObservability({
      app: 'independent-queues',
      analytics: { endpoint: '/analytics', batchSize: 1 },
      errorReporting: { endpoint: '/errors', batchSize: 1 },
    });
    handle.track('disabled');
    handle.capture(new Error('reported'));
    await handle.flush();
    expect(fetchMock.mock.calls.map(([endpoint]) => endpoint)).toEqual(['/errors']);
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string).reports[0]).toMatchObject({
      message: 'reported',
      id: 'err_efefefefefefefefefefefefefefefef',
    });
  });

  it('uploads page views and Server Action errors through configured endpoints', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);

    const handle = await installBrowserObservability({
      app: 'novel-rating',
      release: '1.0.0',
      environment: 'test',
      analytics: {
        endpoint: 'https://admin.local/api/observability/analytics',
        batchSize: 1,
        webVitals: false,
      },
      errorReporting: {
        endpoint: 'https://admin.local/api/observability/errors',
        batchSize: 1,
        captureResourceErrors: false,
      },
    });

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        'https://admin.local/api/observability/analytics',
        expect.objectContaining({
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        })
      );
    });

    handle.captureActionError(new Error('action failed'), 'create-review');

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        'https://admin.local/api/observability/errors',
        expect.objectContaining({
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        })
      );
    });

    const analyticsBody = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
    expect(analyticsBody.events[0]).toMatchObject({
      app: 'novel-rating',
      release: '1.0.0',
      environment: 'test',
      name: 'page_view',
      properties: { path: '/' },
    });

    const errorBody = JSON.parse(fetchMock.mock.calls[1]?.[1]?.body as string);
    expect(errorBody.reports[0]).toMatchObject({
      app: 'novel-rating',
      message: 'action failed',
      source: 'server-action',
      tags: { actionId: 'create-review' },
    });
  });

  it('exposes a first-party telemetry API for business events, errors, and custom measures', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);

    const handle = await installBrowserObservability({
      app: 'novel-rating',
      analytics: {
        endpoint: '/analytics',
        batchSize: 1,
        webVitals: false,
        trackInitialPage: false,
      },
      errorReporting: {
        endpoint: '/errors',
        batchSize: 1,
        captureResourceErrors: false,
      },
    });

    setTelemetryUser({ id: 'u1', tenantId: 'tenant-a', segment: 'paid' });
    track('review.submit', { bookId: 'b1', score: 5 }, { tags: { feature: 'reviews' } });
    measure('search.latency', 42, {
      unit: 'ms',
      properties: { source: 'header' },
      tags: { route: '/search' },
    });
    capture(new Error('domain failed'), {
      source: 'rating-widget',
      tags: { feature: 'rating' },
      extra: { bookId: 'b1' },
    });

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    const analyticsBodies = fetchMock.mock.calls
      .filter(([endpoint]) => endpoint === '/analytics')
      .map(([, init]) => JSON.parse(init?.body as string));
    const errorBody = JSON.parse(
      fetchMock.mock.calls.find(([endpoint]) => endpoint === '/errors')?.[1]?.body as string
    );

    const eventBody = analyticsBodies.find(body =>
      body.events.some((event: { name?: string }) => event.name === 'review.submit')
    );
    const metricBody = analyticsBodies.find(body =>
      body.events.some(
        (event: { name?: string; properties?: { metric?: string } }) =>
          event.name === 'metric' && event.properties?.metric === 'search.latency'
      )
    );

    expect(eventBody.events[0]).toMatchObject({
      name: 'review.submit',
      properties: { bookId: 'b1', score: 5 },
      tags: { feature: 'reviews' },
      user: { id: 'u1', tenantId: 'tenant-a', segment: 'paid' },
    });

    expect(metricBody.events[0]).toMatchObject({
      name: 'metric',
      properties: {
        metric: 'search.latency',
        value: 42,
        unit: 'ms',
        source: 'header',
      },
      tags: { route: '/search' },
    });

    expect(errorBody.reports[0]).toMatchObject({
      message: 'domain failed',
      source: 'rating-widget',
      tags: { feature: 'rating' },
      extra: { bookId: 'b1' },
      user: { id: 'u1', tenantId: 'tenant-a', segment: 'paid' },
    });

    handle.shutdown();
    expect(getTelemetry()).toBeNull();
  });

  it('buffers facade calls made before client telemetry is installed', async () => {
    installBrowserGlobals();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);

    setTelemetryUser({ id: 'early-user' });
    track('early.intent', { source: 'module-load' });

    const handle = await installBrowserObservability({
      app: 'novel-rating',
      analytics: {
        endpoint: '/analytics',
        batchSize: 1,
        webVitals: false,
        trackInitialPage: false,
      },
      errorReporting: false,
    });

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
    expect(body.events[0]).toMatchObject({
      name: 'early.intent',
      properties: { source: 'module-load' },
      user: { id: 'early-user' },
    });

    handle.shutdown();
  });

  it('is a no-op when endpoints are not configured', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);

    const handle = await installBrowserObservability({
      app: 'novel-rating',
      analytics: {},
      errorReporting: {},
    });

    expect(() => handle.page('/books?q=secret')).not.toThrow();
    expect(() => handle.captureActionError(new Error('x'), 'a')).not.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('strips query strings by default before reporting navigation paths', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);

    const handle = await installBrowserObservability({
      app: 'novel-rating',
      includeQueryString: false,
      analytics: {
        endpoint: '/analytics',
        batchSize: 1,
        webVitals: false,
        trackInitialPage: false,
      },
      errorReporting: false,
    });

    handle.page(new URL('https://example.com/books?q=secret#chapter'));

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
    expect(body.events[0].properties.path).toBe('/books');
  });

  it('can include query strings when explicitly enabled', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);

    const handle = await installBrowserObservability({
      app: 'novel-rating',
      includeQueryString: true,
      analytics: {
        endpoint: '/analytics',
        batchSize: 1,
        webVitals: false,
        trackInitialPage: false,
      },
      errorReporting: false,
    });

    handle.page(new URL('https://example.com/books?q=allowed#chapter'));

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
    expect(body.events[0].properties.path).toBe('/books?q=allowed');
  });

  it('reports final Web Vitals facts including INP through the engine endpoint bridge', async () => {
    const listeners = installBrowserGlobals();
    const observers = installPerformanceObserverGlobals();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);

    const handle = await installBrowserObservability({
      app: 'novel-rating',
      analytics: {
        endpoint: '/analytics',
        batchSize: 50,
        webVitals: true,
        trackInitialPage: false,
      },
      errorReporting: false,
    });

    observers.get('largest-contentful-paint')?.([perfEntry({ startTime: 2800 })]);
    observers.get('layout-shift')?.([
      perfEntry({ value: 0.04, hadRecentInput: false }),
      perfEntry({ value: 0.08, hadRecentInput: false }),
    ]);
    observers.get('event')?.([
      perfEntry({ duration: 100, interactionId: 1 }),
      perfEntry({ duration: 260, interactionId: 2 }),
    ]);
    listeners.pagehide?.({ type: 'pagehide' } as Event);
    await handle.flush();

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
    expect(body.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'web_vital',
          properties: expect.objectContaining({ name: 'TTFB', value: 123, path: '/' }),
        }),
        expect.objectContaining({
          name: 'web_vital',
          properties: expect.objectContaining({ name: 'LCP', value: 2800, path: '/' }),
        }),
        expect.objectContaining({
          name: 'web_vital',
          properties: expect.objectContaining({ name: 'INP', value: 260, path: '/' }),
        }),
        expect.objectContaining({
          name: 'web_vital',
          properties: expect.objectContaining({ name: 'CLS', value: 0.12, path: '/' }),
        }),
      ])
    );
  });

  it('attributes the final LCP to its document, image and bounded blocking styles without sending it twice', async () => {
    const listeners = installBrowserGlobals();
    const observers = installPerformanceObserverGlobals();
    const image = 'https://example.com/hero.webp?secret=1#fragment';
    const style = (file: string, end: number, blocking: string = 'blocking') =>
      perfEntry({
        name: `https://example.com/${file}.css?token=secret`,
        initiatorType: 'link',
        renderBlockingStatus: blocking,
        startTime: 600,
        responseEnd: end,
      });
    vi.stubGlobal('performance', {
      getEntriesByType: (type: string) =>
        type === 'navigation'
          ? [{ name: 'https://example.com/', responseStart: 400 }]
          : [
              perfEntry({ name: image, requestStart: 850, startTime: 800, responseEnd: 1450 }),
              style('a', 700),
              style('b', 900),
              style('c', 1050),
              style('d', 1120),
              style('late', 3000),
              style('non-blocking', 1900, 'non-blocking'),
            ],
    });
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);
    const handle = await installBrowserObservability({
      app: 'test-blog',
      analytics: {
        endpoint: '/analytics',
        batchSize: 50,
        webVitals: true,
        trackInitialPage: false,
      },
      errorReporting: false,
    });

    observers.get('paint')?.([perfEntry({ name: 'first-contentful-paint', startTime: 900 })]);
    observers.get('largest-contentful-paint')?.([
      perfEntry({ startTime: 1000 }),
      perfEntry({ startTime: 2000, url: image, element: { tagName: 'IMG', id: 'hero' } }),
    ]);
    Object.assign(window.location, { pathname: '/other', href: 'https://example.com/other' });
    Object.assign(document, { visibilityState: 'hidden' });
    listeners.visibilitychange?.({ type: 'visibilitychange' } as Event);
    listeners.pagehide?.({ type: 'pagehide' } as Event);
    await handle.flush();

    const entries = fetchMock.mock.calls.flatMap(
      call => JSON.parse(call[1]?.body as string).events
    );
    expect(entries.filter(entry => entry.properties.name === 'LCP')).toEqual([
      expect.objectContaining({
        url: '/',
        properties: expect.objectContaining({
          name: 'LCP',
          value: 2000,
          path: '/',
          lcpAttribution: {
            element: 'img#hero',
            resourceUrl: 'https://example.com/hero.webp',
            ttfbMs: 400,
            fcpMs: 900,
            resourceDelayMs: 450,
            resourceDurationMs: 600,
            renderDelayMs: 550,
            blockingStylesheets: [
              { url: 'https://example.com/d.css', startMs: 600, endMs: 1120 },
              { url: 'https://example.com/c.css', startMs: 600, endMs: 1050 },
              { url: 'https://example.com/b.css', startMs: 600, endMs: 900 },
            ],
          },
        }),
      }),
    ]);
  });

  it('keeps text rendering and unavailable image timings distinct', () => {
    const nav = { responseStart: 400 } as PerformanceNavigationTiming;
    const paint = perfEntry({ startTime: 1500 });
    const text = describeLcp(paint, nav, 1000, []);
    expect(text).toMatchObject({ ttfbMs: 400, renderDelayMs: 1100 });
    expect(text).not.toHaveProperty('resourceDurationMs');
    const unobservedImage = describeLcp(
      { ...paint, url: 'https://cdn.example/hero.webp' },
      nav,
      1000,
      []
    );
    expect(unobservedImage).toMatchObject({
      resourceUrl: 'https://cdn.example/hero.webp',
      afterTtfbMs: 1100,
    });
    expect(unobservedImage).not.toHaveProperty('renderDelayMs');
    expect(describeLcp(paint, undefined, undefined, [])).not.toHaveProperty('renderDelayMs');
  });

  it('retries failed endpoint uploads with backoff without blocking the page', async () => {
    vi.useFakeTimers();
    const listeners = installBrowserGlobals();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);

    const handle = await installBrowserObservability({
      app: 'novel-rating',
      analytics: {
        endpoint: '/analytics',
        batchSize: 1,
        webVitals: false,
        trackInitialPage: false,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 100,
      },
      errorReporting: false,
    });

    handle.page('/retry');

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    await vi.advanceTimersByTimeAsync(200);

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    expect(listeners.online).toBeTypeOf('function');
    handle.shutdown();
  });

  it('does not let the interval spam uploads while a retry is pending', async () => {
    vi.useFakeTimers();
    installBrowserGlobals();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValue(new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);

    const handle = await installBrowserObservability({
      app: 'novel-rating',
      analytics: {
        endpoint: '/analytics',
        batchSize: 1,
        flushIntervalMs: 1000,
        webVitals: false,
        trackInitialPage: false,
        retryBaseDelayMs: 10_000,
        retryMaxDelayMs: 10_000,
      },
      errorReporting: false,
    });

    handle.track('retry.pending');

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(8000);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    handle.shutdown();
  });
});

/**
 * inbound-filter 单测 —— 这套规则就是为了挡掉 Vite HMR 的
 * "send was called before connect" 之类的 dev-runtime 噪声，
 * 别让 admin observability 通道被刷爆。回归测试一下。
 */
describe('error inbound filters', () => {
  it('drops unhandled rejections originating from @vite/client', () => {
    const patterns = resolveIgnorePatterns(undefined);
    const viteHmrError = new Error('send was called before connect');
    viteHmrError.stack =
      'Error: send was called before connect\n' +
      '    at Object.send (http://localhost:3000/@vite/client:384:15)';
    expect(shouldIgnore(patterns, undefined, viteHmrError)).toBe(true);
  });

  it('drops error events whose filename is a dev-runtime URL', () => {
    const patterns = resolveIgnorePatterns(undefined);
    expect(shouldIgnore(patterns, 'http://localhost:3000/@vite/client', null)).toBe(true);
    expect(shouldIgnore(patterns, 'http://localhost:3000/@react-refresh', null)).toBe(true);
  });

  it('drops errors from browser extensions', () => {
    const patterns = resolveIgnorePatterns(undefined);
    expect(shouldIgnore(patterns, 'chrome-extension://abc/content.js', null)).toBe(true);
  });

  it('keeps real application errors untouched', () => {
    const patterns = resolveIgnorePatterns(undefined);
    const appError = new Error('Cannot read property foo of undefined');
    appError.stack =
      'Error: Cannot read property foo of undefined\n' +
      '    at HomePage (http://localhost:3000/src/pages/HomePage.tsx:42:7)';
    expect(shouldIgnore(patterns, 'http://localhost:3000/src/pages/HomePage.tsx', appError)).toBe(
      false
    );
  });

  it('honors ignoreSourcePatterns: false to disable filtering entirely', () => {
    const patterns = resolveIgnorePatterns(false);
    expect(patterns).toEqual([]);
    expect(shouldIgnore(patterns, 'http://localhost:3000/@vite/client', null)).toBe(false);
  });

  it('lets callers append custom patterns alongside the defaults', () => {
    const patterns = resolveIgnorePatterns([/MyVendorBundle/]);
    expect(shouldIgnore(patterns, 'http://localhost:3000/@vite/client', null)).toBe(true);
    expect(shouldIgnore(patterns, 'http://localhost:3000/MyVendorBundle.js', null)).toBe(true);
    expect(shouldIgnore(patterns, 'http://localhost:3000/src/app.ts', null)).toBe(false);
  });
});

function installBrowserGlobals(): Record<string, EventListener> {
  const listeners: Record<string, EventListener> = {};
  const storage = new Map<string, string>();

  vi.stubGlobal('window', {
    location: {
      pathname: '/',
      search: '',
      origin: 'https://example.com',
      href: 'https://example.com/',
    },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    addEventListener: vi.fn((type: string, listener: EventListener) => {
      listeners[type] = listener;
    }),
    removeEventListener: vi.fn(),
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  });
  vi.stubGlobal('document', {
    title: 'Novel Rating',
    referrer: '',
    visibilityState: 'visible',
    addEventListener: vi.fn((type: string, listener: EventListener) => {
      listeners[type] = listener;
    }),
    removeEventListener: vi.fn(),
  });

  return listeners;
}

function installPerformanceObserverGlobals(): Map<
  string,
  (entries: Array<PerformanceEntry & Record<string, unknown>>) => void
> {
  const observers = new Map<
    string,
    (entries: Array<PerformanceEntry & Record<string, unknown>>) => void
  >();

  class FakePerformanceObserver {
    private readonly callback: PerformanceObserverCallback;

    constructor(callback: PerformanceObserverCallback) {
      this.callback = callback;
    }

    observe(options: PerformanceObserverInit & { type?: string }): void {
      if (!options.type) return;
      observers.set(options.type, entries => {
        this.callback(
          { getEntries: () => entries } as unknown as PerformanceObserverEntryList,
          this as unknown as PerformanceObserver
        );
      });
    }

    disconnect(): void {}
  }

  vi.stubGlobal('performance', {
    getEntriesByType: (type: string) => (type === 'navigation' ? [{ responseStart: 123 }] : []),
  });
  vi.stubGlobal('PerformanceObserver', FakePerformanceObserver);

  return observers;
}

function perfEntry(values: Record<string, unknown>): PerformanceEntry & Record<string, unknown> {
  return {
    duration: 0,
    entryType: 'test',
    name: 'test',
    startTime: 0,
    toJSON: () => ({}),
    ...values,
  } as PerformanceEntry & Record<string, unknown>;
}
