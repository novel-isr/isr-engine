import type { ISRConfig } from 'isr-engine';

const rememberLocale = process.env.E2E_REMEMBER_LOCALE === '1';

export default {
  renderMode: 'ssr',
  revalidate: 60,
  routes: {
    '/': 'ssr',
    '/static': 'ssg',
    '/article': 'ssr',
    '/cached': 'isr',
    ...(rememberLocale && { '/en/cached': 'isr' as const }),
    '/regenerated': { mode: 'ssg', ttl: 1, staleWhileRevalidate: 30 },
  },
  runtime: {
    site: 'http://127.0.0.1:43138',
    services: { api: undefined, telemetry: undefined },
    redis: process.env.E2E_REDIS_URL
      ? {
          url: process.env.E2E_REDIS_URL,
          host: undefined,
          port: undefined,
          password: undefined,
          keyPrefix: 'e2e-production:',
          invalidationChannel: undefined,
        }
      : undefined,
    experiments: {},
    i18n: {
      locales: ['en', 'zh-CN'],
      defaultLocale: 'en',
      prefixDefault: rememberLocale,
      rememberLocale,
      compactFlight: true,
      endpoint: undefined,
      fallbackLocal: {
        en: { notFoundTitle: 'Page not found', greeting: 'Welcome' },
        'zh-CN': {
          notFoundTitle: '页面未找到',
          greeting: '你好 🌏',
          dictionary: '$1 </script> 示例'.repeat(200),
        },
      },
      ttl: 60_000,
      timeoutMs: 1000,
      remoteSource: 'remote',
      fallbackSource: 'local',
    },
    seo: undefined,
    telemetry: {
      app: 'production-e2e',
      release: undefined,
      environment: 'production',
      includeQueryString: false,
      events: false,
      errors: { endpoint: '/api/observability/errors', sampleRate: 1, captureResourceErrors: true },
      webVitals: false,
      exporters: [],
      integrations: { sentry: undefined },
    },
  },
  ssg: {
    routes: ['/static', '/regenerated'],
    concurrent: 1,
    requestTimeoutMs: 30_000,
    maxRetries: 1,
    retryBaseDelayMs: 50,
    failBuildThreshold: 0,
  },
  server: {
    port: Number(process.env.E2E_PRODUCTION_PORT ?? process.env.PORT ?? 43138),
    host: '127.0.0.1',
    strictPort: true,
    ops: {
      authToken: undefined,
      tokenHeader: 'x-isr-admin-token',
      health: { enabled: true, public: true },
      metrics: { enabled: false, public: false },
      inventory: { enabled: false, public: false },
    },
  },
} satisfies ISRConfig;
