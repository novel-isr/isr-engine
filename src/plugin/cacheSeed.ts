import type { IncomingMessage, ServerResponse } from 'node:http';
import type { HandleContext, StaticSeedDenial, StaticSeedResult } from './cacheContext';
import type { ResolvedRouteRule } from './cacheRouting';
import { Logger } from '../logger/Logger';
import { readCookie } from '@/utils/cookie';
import { getRequestContext } from '@/context/RequestContext';
import { RSC_URL_POSTFIX } from '@/utils/isrPath';
import { raceWithTimeout } from './cacheRead';
const logger = Logger.getInstance();

function seedDenial(res: ServerResponse): StaticSeedDenial {
  const retryAfter = res.getHeader('Retry-After');
  return {
    statusCode: res.statusCode >= 400 && res.statusCode <= 599 ? res.statusCode : 503,
    retryAfter:
      typeof retryAfter === 'string' || typeof retryAfter === 'number'
        ? String(retryAfter)
        : undefined,
  };
}

function sendSeedDenial(res: ServerResponse, denial: StaticSeedDenial): void {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.statusCode = denial.statusCode;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (denial.retryAfter) res.setHeader('Retry-After', denial.retryAfter);
  res.end(
    JSON.stringify({
      error: denial.statusCode === 429 ? 'Too many requests' : 'Static seed admission unavailable',
    })
  );
}

// null means admission was denied and the response was handled.
// undefined is a normal miss and lets the caller render the page.
export async function readStaticSeed(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: HandleContext,
  resolved: ResolvedRouteRule,
  cacheKey: string,
  logicalPath: string,
  url: string,
  isActive: () => boolean
) {
  const staticSeed = ctx.staticSeed;
  if (
    ctx.state.invalidationGeneration === 0 &&
    staticSeed &&
    (!ctx.staticSeedInfo || ctx.staticSeedInfo(logicalPath)) &&
    !url.includes('?') &&
    !url.endsWith(RSC_URL_POSTFIX) &&
    !ctx.hostIsolation &&
    (!ctx.variantIsolation ||
      (ctx.experimentIndependentStaticSeed &&
        // Only server assignments and the default bucket may create seed markers.
        (Object.keys(getRequestContext()?.experiments ?? {}).length > 0 ||
          !readCookie(req, ctx.variantCookieName))))
  ) {
    let seedTask = ctx.seeded.get(cacheKey);
    const leader = !seedTask;
    if (!seedTask) {
      // Reserve the task before admission yields, so followers never spend another quota.
      seedTask = Promise.resolve().then<StaticSeedResult>(async () => {
        try {
          if (ctx.staticSeedAdmission && !(await ctx.staticSeedAdmission(req, res)))
            return seedDenial(res);
        } catch (error) {
          logger.warn('SSG seed admission failed; refusing origin fallback', error);
          if (!res.headersSent && !res.writableEnded && !res.destroyed) {
            res.statusCode = 503;
            res.setHeader('Cache-Control', 'no-store');
            res.end('Static seed admission unavailable');
          } else if (!res.writableEnded && !res.destroyed) {
            res.destroy(error instanceof Error ? error : undefined);
          }
          return seedDenial(res);
        }
        if (!isActive()) return seedDenial(res);
        const generation = ctx.state.invalidationGeneration;
        if (generation !== 0) return true;
        const seed = await raceWithTimeout(
          staticSeed.call(
            ctx,
            logicalPath,
            String(res.getHeader('content-security-policy') || "default-src 'self'")
          ),
          ctx.l2ReadTimeoutMs
        );
        if (!seed) {
          ctx.seeded.delete(cacheKey);
          return true;
        }
        const lease = ctx.cache.coherence
          ? await raceWithTimeout(ctx.cache.coherence.beginRender(), ctx.l2ReadTimeoutMs)
          : undefined;
        if (lease && lease.revision !== '0') return true;
        if (generation !== ctx.state.invalidationGeneration) return true;
        const ttl = resolved.ttlSeconds * 1000;
        const seededEntry = {
          ...seed,
          tags: [...seed.tags, `${ctx.pathTagPrefix}__static_seed`],
          expiresAt: seed.storedAt + ttl,
          hardExpiresAt: seed.storedAt + ttl + resolved.swrSeconds * 1000,
          pathTag: `${ctx.pathTagPrefix}${logicalPath}`,
        };
        if (Date.now() >= seededEntry.hardExpiresAt) return true;
        if (ctx.cache.coherence) {
          if (lease && ctx.cache.coherence.seed)
            await raceWithTimeout(
              ctx.cache.coherence.seed(cacheKey, seededEntry, lease),
              ctx.l2ReadTimeoutMs
            );
        } else {
          ctx.cache.set(cacheKey, seededEntry);
        }
        return true;
      });
      ctx.seeded.set(cacheKey, seedTask);
    }
    try {
      const result = await seedTask;
      if (result !== true) {
        if (ctx.seeded.get(cacheKey) === seedTask) ctx.seeded.delete(cacheKey);
        // Fan out one bounded denial instead of making N followers retry N successive leaders.
        if (!leader && isActive()) sendSeedDenial(res, result);
        return null;
      }
      if (!isActive()) return;
      return ctx.cache.getAsync
        ? await raceWithTimeout(ctx.cache.getAsync(cacheKey), ctx.l2ReadTimeoutMs)
        : ctx.cache.get(cacheKey);
    } catch (error) {
      if (ctx.seeded.get(cacheKey) === seedTask) ctx.seeded.delete(cacheKey);
      logger.warn('SSG build seed unavailable; rendering origin', error);
    }
  }
}
