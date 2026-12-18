import { parseCacheDirectives, hasPrivateRequest } from './cachePolicy';
import {
  recordHttpRequest,
  cacheEntriesGauge,
  cacheRevalidatingGauge,
} from '../metrics/PromMetrics';
import type { Connect } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { RSC_URL_POSTFIX, stripQuery, stripRscSuffix } from '@/utils/isrPath';
import {
  matchRouteRule,
  isCacheableMode,
  isBypassPath,
  parseModeOverride,
  setHeaderOnce,
  buildCacheKey,
} from './cacheRouting';
import type { RenderSlot, HandleContext } from './cacheContext';
import { renderWait, renderBusy, renderTtl } from './renderLease';
import { runMissPath } from './cacheMiss';
import {
  BG_REVALIDATE_HEADER,
  PREFETCH_HEADER,
  triggerBackgroundRevalidation,
  triggerPrefetch,
} from './cacheRefresh';
import { replayCachedEntry, deriveStaleReason } from './cacheReplay';
import { readSharedEntry, raceWithTimeout } from './cacheRead';
import { readStaticSeed } from './cacheSeed';

/** Dev-only RSC transport identity. Generation-bound responses are single-use representations. */
const DEV_STYLE_GENERATION_HEADER = 'x-isr-engine-dev-style-generation';

/**
 * 单次请求的缓存处理
 */
export async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  next: Connect.NextFunction,
  ctx: HandleContext
): Promise<void> {
  // Observe cancellation before the first asynchronous cache operation. A response
  // can close while L2, a seed, or a single-flight leader is still pending.
  let closed = false;
  const cleanupLifetime = (): void => {
    res.removeListener('close', markClosed);
  };
  const markClosed = (): void => {
    closed = true;
    res.removeListener('finish', cleanupLifetime);
  };
  res.once('close', markClosed);
  res.once('finish', cleanupLifetime);
  const isActive = (): boolean => !closed && !req.aborted && !res.destroyed && !res.writableEnded;
  if (!isActive()) return;
  const url = req.url || '/';
  const method = req.method || 'GET';

  // ─── prom-client：单一观测点 —— 响应结束时记录所有标签 ──────
  const startNs = process.hrtime.bigint();
  res.once('finish', () => {
    try {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      const route = stripRscSuffix(stripQuery(url)) || '/';
      const cache = String(res.getHeader('X-Cache-Status') || 'BYPASS');
      const mode = String(res.getHeader('X-Resolved-Mode') || 'unknown');
      recordHttpRequest({
        method,
        route: ctx.metricRouteLabel?.(route) ?? route,
        status: res.statusCode,
        mode,
        cache,
        durationMs,
      });
      cacheEntriesGauge.set({ backend: ctx.cache.backend }, ctx.cache.size);
      cacheRevalidatingGauge.set(ctx.revalidating.size);
    } catch {
      /* metrics 失败不能影响响应 */
    }
  });

  if ((method !== 'GET' && method !== 'HEAD') || isBypassPath(url)) {
    setHeaderOnce(res, 'X-Cache-Status', 'BYPASS');
    next();
    return Promise.resolve();
  }

  // A generation-bound Flight response is a one-request transport representation:
  // its stylesheet hrefs are stamped for exactly one client navigation generation.
  // Reading or writing it through the URL-keyed ISR cache would either lose that
  // generation (prefetch poisoning) or retain one entry per navigation forever.
  // Keep validation downstream so malformed headers still fail at the request parser.
  if (
    ctx.development &&
    stripQuery(url).endsWith(RSC_URL_POSTFIX) &&
    req.headers[DEV_STYLE_GENERATION_HEADER] !== undefined
  ) {
    setHeaderOnce(res, 'X-Cache-Status', 'BYPASS');
    next();
    return Promise.resolve();
  }

  const control = req.headers['cache-control'];
  const requestDirectives = control ? parseCacheDirectives(control) : undefined;
  const logicalPath = stripRscSuffix(stripQuery(url));
  const pragmaNoCache =
    control === undefined &&
    req.headers.pragma !== undefined &&
    parseCacheDirectives(req.headers.pragma).has('no-cache');
  if (
    hasPrivateRequest(req, ctx.variantCookieName, ctx.i18n, logicalPath) ||
    requestDirectives?.has('no-store') ||
    requestDirectives?.has('no-cache') ||
    pragmaNoCache
  ) {
    setHeaderOnce(res, 'X-Cache-Status', 'BYPASS');
    next();
    return;
  }

  let resolved = matchRouteRule(logicalPath, ctx.rules);

  // 运行时模式覆盖：?mode=isr|ssr|ssg
  // 用于开发 / 调试时临时观察不同模式的效果，不需要改 ssr.config
  const overrideMode = ctx.development ? parseModeOverride(url) : undefined;
  if (overrideMode) {
    resolved = { ...resolved, mode: overrideMode };
    setHeaderOnce(res, 'X-Mode-Source', 'query-override');
  } else {
    setHeaderOnce(res, 'X-Mode-Source', 'config');
  }
  setHeaderOnce(res, 'X-Resolved-Mode', resolved.mode);
  if (resolved.mode === 'ssg') setHeaderOnce(res, 'X-Served-By', 'ssg-runtime');

  if (!isCacheableMode(resolved.mode)) {
    setHeaderOnce(res, 'X-Cache-Status', 'BYPASS');
    next();
    return Promise.resolve();
  }

  const cacheKey = buildCacheKey(method, url, req, ctx);
  setHeaderOnce(res, 'X-Cache-Key', cacheKey);

  // 后台重验证请求：忽略所有缓存状态，强制 MISS 并重新入库
  const isBgRevalidate =
    String(req.headers[BG_REVALIDATE_HEADER] || '') === '1' &&
    req.headers['x-isr-internal-token'] === ctx.internalToken;
  if (isBgRevalidate) {
    setHeaderOnce(res, 'X-Cache-Status', 'REVALIDATING');
    await runMissPath(req, res, next, ctx, resolved, cacheKey, /* swrBgKey */ cacheKey, isActive);
    return;
  }

  let entry = ctx.cache.get(cacheKey);

  if (!entry && ctx.cache.getAsync) entry = await readSharedEntry(ctx, cacheKey);
  if (!isActive()) return;
  if (!entry && resolved.mode === 'ssg' && ctx.staticSeed) {
    const seed = await readStaticSeed(
      req,
      res,
      ctx,
      resolved,
      cacheKey,
      logicalPath,
      url,
      isActive
    );
    if (seed === null) return;
    entry = seed;
  }
  if (!isActive()) return;
  const now = Date.now();

  // Request age constraints apply to every representation, including build seeds.
  // Rendering origin without cache admission preserves the shared entry for other requests.
  const maxAgeValues = requestDirectives?.get('max-age');
  if (maxAgeValues) {
    const valid = maxAgeValues.every(value => value !== undefined && /^\d+$/.test(value));
    const maxAge = valid ? Math.min(...maxAgeValues.map(value => Number(value))) : -1;
    const ageMs = entry ? Math.max(0, now - entry.storedAt) : Infinity;
    if (!entry || now >= entry.expiresAt || ageMs > maxAge * 1000) {
      setHeaderOnce(res, 'X-Cache-Status', 'BYPASS');
      next();
      return;
    }
  }

  // HIT
  if (entry && now < entry.expiresAt) {
    replayCachedEntry(ctx, res, entry, cacheKey, 'HIT');
    // 异步预热相关路径（不阻塞 client 响应）。仅普通 HIT 触发，预热请求自身命中 HIT 不再二次预热。
    const isPrefetchRequest = String(req.headers[PREFETCH_HEADER] || '') === '1';
    if (!isPrefetchRequest && ctx.prefetchOnHit) {
      triggerPrefetch(req, logicalPath, cacheKey, ctx);
    }
    return;
  }

  // STALE（TTL 已过但仍在 SWR 窗口内）：回放旧内容 + 后台异步重验证
  if (entry && now < entry.hardExpiresAt) {
    // reason 必须在 trigger 之前算 —— trigger 会把当前 key 加进 revalidating Set,
    // 那样本次请求自己看自己就成了 swr-bg-pending，语义反了。
    const reason = deriveStaleReason(cacheKey, ctx, now);
    replayCachedEntry(ctx, res, entry, cacheKey, 'STALE', reason);
    triggerBackgroundRevalidation(req, cacheKey, ctx);
    return;
  }

  // 硬过期：剔除并走 MISS
  if (entry && !ctx.cache.coherence) {
    ctx.cache.delete(cacheKey);
  }

  // ─── MISS single-flight：并发 MISS 合并成 1 次回源 ───
  // 首请求注册 inflight，后续 follower 等其完成后重读 cache HIT 回放。
  // 本地缓存超时允许独立渲染。共享缓存持有有效租约期间不得并发回源。
  let ownedSlot: RenderSlot | undefined;
  if (ctx.singleflightWaitMs > 0) {
    const deadline = performance.now() + renderWait(ctx);
    for (;;) {
      const existing = ctx.inflightRegens.get(cacheKey);
      // A hung renderer can outlive its Redis key. Let one new local
      // requester run election again once the maximum renewal horizon passes.
      if (
        !existing ||
        (existing.replaceAfter !== undefined && performance.now() >= existing.replaceAfter)
      )
        break;
      const remaining = deadline - performance.now();
      if (remaining > 0) await raceWithTimeout(existing.promise, remaining);
      if (!isActive()) return;
      let recheck = ctx.cache.get(cacheKey);

      if (!recheck && ctx.cache.getAsync) recheck = await readSharedEntry(ctx, cacheKey);
      if (!isActive()) return;
      const nowAfter = Date.now();
      if (recheck && nowAfter < recheck.expiresAt) {
        replayCachedEntry(ctx, res, recheck, cacheKey, 'HIT');
        return;
      }
      if (recheck && nowAfter < recheck.hardExpiresAt) {
        replayCachedEntry(
          ctx,
          res,
          recheck,
          cacheKey,
          'STALE',
          deriveStaleReason(cacheKey, ctx, nowAfter)
        );
        return;
      }
      if (ctx.cache.coherence?.claim) {
        if (ctx.cache.coherence.renew) {
          if (
            existing.busy ||
            ctx.inflightRegens.get(cacheKey) === existing ||
            performance.now() >= deadline
          ) {
            renderBusy(res);
            return;
          }
          // A disconnected or superseded leader produced no shareable result.
          // Re-enter election synchronously, preserving this follower's deadline.
          if (existing.retry) continue;
        }
        // Successful private/no-store responses must still render independently.
        res.setHeader('X-Cache-Status', 'BYPASS');
        next();
        return;
      }
      break; // Local-only fallback.
    }
    // 注册自己为 leader —— deferred resolver 模式：先声明再被 Promise 构造器覆盖
    let resolveFn!: () => void;
    const promise = new Promise<void>(resolve => {
      resolveFn = resolve;
    });
    ownedSlot = { promise, resolve: resolveFn };
    if (ctx.cache.coherence?.renew) ownedSlot.replaceAfter = deadline + renderTtl(ctx, false);
    ctx.inflightRegens.set(cacheKey, ownedSlot);
  }

  await runMissPath(req, res, next, ctx, resolved, cacheKey, null, isActive, ownedSlot);
}
