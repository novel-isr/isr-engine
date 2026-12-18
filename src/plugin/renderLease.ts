import type { CacheRenderLease } from '../cache/ResponseCacheBackend';
import type { ServerResponse } from 'node:http';
import { Logger } from '../logger/Logger';
import { raceWithTimeout } from './cacheRead';
import type { HandleContext } from './cacheContext';
import { replayCachedEntry } from './cacheReplay';
const logger = Logger.getInstance();

export function renderWait(ctx: HandleContext) {
  return ctx.cache.coherence?.renew ? ctx.coordinatedWaitMs : ctx.singleflightWaitMs;
}

export function renderBusy(res: ServerResponse) {
  res
    .writeHead(503, { 'Retry-After': '1', 'Cache-Control': 'no-store', 'X-Cache-Status': 'BYPASS' })
    .end();
}

export function renderTtl(ctx: HandleContext, background: boolean) {
  const window = background ? ctx.bgTimeoutMs : ctx.singleflightWaitMs;
  return Math.ceil(ctx.cache.coherence?.renew ? Math.min(window, 1000) : window);
}

// Only one heartbeat may be in flight. Never revive a lost reservation, nor
// hold a key indefinitely when the renderer hangs or the process disappears.
export function keepReservation(
  ctx: HandleContext,
  key: string,
  lease: CacheRenderLease,
  background: boolean
) {
  const store = ctx.cache.coherence;
  const renew = store?.renew?.bind(store);
  if (!renew) return;
  const ttl = renderTtl(ctx, background);
  const deadline = performance.now() + (background ? ctx.bgTimeoutMs : ctx.coordinatedWaitMs);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    timer = setTimeout(
      async () => {
        if (stopped || performance.now() >= deadline) return;
        try {
          const renewed = await renew(key, lease, ttl);
          if (renewed && !stopped) schedule();
        } catch (error) {
          logger.warn('Render reservation renewal failed', error);
        }
      },
      Math.max(1, Math.floor(ttl / 3))
    );
    timer.unref?.();
  };
  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

// One local leader per key competes for a short Redis reservation. Contenders
// read only committed, validated responses. Failure or timeout never permits an
// unfenced write. Background requests have already served their stale response.
export async function reserveRender(
  ctx: HandleContext,
  key: string,
  res: ServerResponse,
  background: boolean,
  isActive: () => boolean
): Promise<CacheRenderLease | undefined> {
  const store = ctx.cache;
  const coherence = store.coherence;
  if (!coherence) return;
  if (!coherence.claim || !coherence.release || !store.getAsync || !(ctx.singleflightWaitMs > 0))
    return raceWithTimeout(coherence.beginRender(), ctx.l2ReadTimeoutMs);

  const started = performance.now();
  const deadline = started + renderWait(ctx);
  const ttl = renderTtl(ctx, background);
  const release = (lease: CacheRenderLease) => {
    void coherence
      .release?.(key, lease)
      .catch(error => logger.warn('Render reservation release failed', error));
  };
  // Check promptly during short renders. Bound polling for slow origins.
  let backoff = 4;
  while (isActive()) {
    const claim = coherence.claim(key, ttl);
    const lease = await raceWithTimeout(claim, ctx.l2ReadTimeoutMs);
    if (lease === undefined) {
      // A timed-out Redis write might still have succeeded.
      void claim
        .then(late => {
          if (late) release(late);
        })
        .catch(() => undefined);
      return;
    }
    if (lease) {
      // Close the race between our initial MISS and the previous owner's commit.
      let keep = false;
      try {
        if (!isActive()) return;
        const current = await raceWithTimeout(store.getAsync(key), ctx.l2ReadTimeoutMs);
        if (!isActive()) return;
        if (current && current.expiresAt > Date.now()) {
          if (background) res.writeHead(204).end();
          else replayCachedEntry(ctx, res, current, key, 'HIT');
          return;
        }
        keep = true;
        return lease;
      } finally {
        if (!keep) release(lease);
      }
    }
    if (!isActive()) return;
    if (background) {
      res.writeHead(204).end();
      return;
    }
    // A read sees a publication immediately. Avoid a second Lua call on
    // every poll while the current owner is still likely to be rendering.
    const nextClaim = performance.now() + Math.min(50, ttl / 3);
    do {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        if (coherence.renew) renderBusy(res);
        return;
      }
      await new Promise(resolve =>
        setTimeout(resolve, Math.min(remaining, backoff + Math.random() * 2))
      );
      if (!isActive()) return;
      const fresh = await raceWithTimeout(store.getAsync(key), ctx.l2ReadTimeoutMs);
      if (!isActive()) return;
      if (fresh && fresh.expiresAt > Date.now()) {
        replayCachedEntry(ctx, res, fresh, key, 'HIT');
        return;
      }
      if (performance.now() - started > 60) backoff = Math.min(backoff * 2, 50);
    } while (isActive() && performance.now() < Math.min(nextClaim, deadline));
  }
}
