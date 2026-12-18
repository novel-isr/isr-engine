import { MetadataHttpError, requestMetadataJson, resolveMetadataUrl } from './metadataTransport';
import type {
  SiteRuntimeConfig,
  SiteRuntimeContext,
  RuntimeServices,
  RuntimeServiceBase,
} from './siteHookContracts';

export function fillTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(vars[k] ?? ''));
}

export async function fetchMetadataJson(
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

export function resolveAdminUrl(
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

export function resolveRuntimeServices(runtime: SiteRuntimeConfig): RuntimeServices {
  const services = runtime.services ?? {};
  const api = services.api;
  return {
    api,
    telemetry: services.telemetry ?? api,
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
