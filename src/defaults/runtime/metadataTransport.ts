import { createOriginLimiter } from '../../utils/originLimiter';
import { trimTrailingSlashes } from '../../utils/trimTrailingSlashes';

export class MetadataHttpError extends Error {
  constructor(readonly status: number) {
    super(`Metadata request failed with HTTP ${status}`);
  }
}

export function resolveMetadataUrl(
  endpoint: string,
  baseUrl: string | undefined | (() => string | null | undefined)
): string | null {
  if (/^(https?:)?\/\//i.test(endpoint)) return endpoint;
  const base = typeof baseUrl === 'function' ? baseUrl() : baseUrl;
  return base ? `${trimTrailingSlashes(base)}/${endpoint.replace(/^\/+/, '')}` : null;
}

// Shared across the metadata endpoints in this runtime, including direct SEO reads.
const limitMetadata = createOriginLimiter();

export async function requestMetadataJson(
  url: string,
  timeoutMs: number | null = 1200
): Promise<unknown> {
  const signal = timeoutMs !== null && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  return limitMetadata(async () => {
    const response =
      timeoutMs === null
        ? await fetch(url)
        : await fetch(url, {
            headers: { Accept: 'application/json' },
            signal,
          });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new MetadataHttpError(response.status);
    }
    return response.status === 204 ? null : response.json();
  }, signal);
}
