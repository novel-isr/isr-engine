import type {
  SiteRuntimeConfig,
  SiteRuntimeContext,
  ServerErrorContext,
  SiteHooksConfig,
  ServerHooksOutput,
} from './siteHookContracts';
import { resolveAdminUrl } from './siteMetadata';

export function createPlatformOnError(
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
