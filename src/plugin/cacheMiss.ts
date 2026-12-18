import { captureAndStore } from './responseTransport';
import { hasSetCookie, stripBootstrapAnonCookie, hasPrivateResponse } from './cachePolicy';
import { compileCspNonceTemplate } from '../security/cspNonceTemplate';
import type { CacheRenderLease } from '../cache/ResponseCacheBackend';
import type { IsrCachedEntry } from './isrCacheStore';
import type { Connect } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Logger } from '../logger/Logger';
import { stripQuery, stripRscSuffix } from '@/utils/isrPath';
import { collectTags, runWithTagStore, isUncacheable } from '@/rsc/cacheTag';
import { getRequestContext } from '@/context/RequestContext';
import type { ResolvedRouteRule } from './cacheRouting';
import type { RenderSlot, HandleContext } from './cacheContext';
import { renderTtl, keepReservation, reserveRender } from './renderLease';
/** 单条缓存条目 —— 与 IsrCacheStore 对齐 */
type CachedEntry = IsrCachedEntry;
const logger = Logger.getInstance();

/**
 * MISS 路径：放行到下游渲染 + 捕获字节入缓存
 */
export async function runMissPath(
  _req: IncomingMessage,
  res: ServerResponse,
  next: Connect.NextFunction,
  ctx: HandleContext,
  resolved: ResolvedRouteRule,
  cacheKey: string,
  bgRevalidateKey: string | null,
  isActive: () => boolean,
  ownedSlot?: RenderSlot
): Promise<void> {
  if (!res.getHeader('X-Cache-Status')) {
    res.setHeader('X-Cache-Status', 'MISS');
  }
  const ttl = resolved.ttlSeconds;
  const swr = resolved.swrSeconds;
  let admission: Promise<unknown> | undefined;

  // Single-flight 释放：无论入缓存成功/失败/响应中断，本次 leader 渲染结束后
  // 必须释放 inflight 锁，否则 follower 永远等不到 promise resolve。
  // 用 res.once('close') 兜底（client 中断 / OOM 等异常退出场景）。
  //
  // 关键：仅当本次是 normal MISS leader（bgRevalidateKey === null）时才释放——
  // bg 重验证路径不持有 inflight，若误释放会清掉一个并发 MISS leader 注册的 slot，
  // 导致 follower 提前唤醒读到过时缓存。
  const slot = bgRevalidateKey === null ? ownedSlot : undefined;
  if (slot) {
    // 用闭包绑定首次注册的 slot 引用，避免后续错释放
    let released = false;
    const releaseSingleflight = (): void => {
      if (released) return;
      released = true;
      res.removeListener('close', onClose);
      res.removeListener('finish', onFinish);
      // 仅在 map 里仍是同一 slot 时才删除（防御并发清理 / handler.clear）
      if (ctx.inflightRegens.get(cacheKey) === slot) {
        ctx.inflightRegens.delete(cacheKey);
      }
      slot.resolve();
    };
    const onClose = (): void => {
      if (!res.writableFinished) {
        slot.retry = true;
        releaseSingleflight();
      }
    };
    const onFinish = (): void => {
      if (res.statusCode === 503) slot.busy = true;
      if (admission) void admission.finally(releaseSingleflight).catch(() => undefined);
      else releaseSingleflight();
    };
    res.once('close', onClose);
    res.once('finish', onFinish);
  }

  let renderLease: CacheRenderLease | undefined;
  if (ctx.cache.coherence) {
    try {
      renderLease = await reserveRender(ctx, cacheKey, res, bgRevalidateKey !== null, isActive);
    } catch (error) {
      logger.warn('Response cache render admission unavailable; rendering without cache', error);
    }
  }
  let committed = false;
  if (renderLease?.owner) {
    const lease = renderLease;
    if (slot && ctx.cache.coherence?.renew) {
      slot.replaceAfter = performance.now() + ctx.coordinatedWaitMs + renderTtl(ctx, false);
    }
    const stop = keepReservation(ctx, cacheKey, lease, bgRevalidateKey !== null);
    const release = () => {
      stop?.();
      if (!committed)
        void ctx.cache.coherence
          ?.release?.(cacheKey, lease)
          .catch(error => logger.warn('Render reservation release failed', error));
    };
    if (!isActive()) {
      release();
      return;
    }
    const finish = () => {
      res.removeListener('finish', finish);
      res.removeListener('close', finish);
      if (admission) void admission.then(release, release);
      else release();
    };
    res.once('close', finish);
    res.once('finish', finish);
  }
  if (!isActive()) return;
  if (ctx.cache.coherence && !renderLease) res.setHeader('X-Cache-Status', 'BYPASS');
  if (renderLease) ctx.state.reconcileContent(renderLease);

  const renderGeneration = ctx.state.invalidationGeneration;
  runWithTagStore(() => {
    captureAndStore(res, ctx.maxCachedBodyBytes, cacheKey, captured => {
      if (captured.overflow || renderGeneration !== ctx.state.invalidationGeneration) return;
      if (hasPrivateResponse(captured.headers)) return;
      const requestContext = getRequestContext();
      if (requestContext?.userId || requestContext?.sessionToken || requestContext?.sessionUser)
        return;
      if (captured.statusCode !== 200) return;
      const ct = String(captured.headers['content-type'] || '');
      if (!ct.includes('text/html') && !ct.includes('text/x-component')) return;

      // 用户态响应禁止缓存：含 Set-Cookie 的响应意味着服务端在给本次请求者下发
      // session/CSRF token/身份识别。若入缓存，后续 HIT 回放会把 cookie 发给其他用户，
      // 等同于跨账号会话泄露（高危）。
      //
      // 例外：bootstrap `anon` cookie（A/B 分桶用的浏览器维度 UUID）—— engine 入口
      // 在 cookie 缺失时落一次，cookie 本身只是 identity anchor，跟用户身份 / 鉴权
      // 解耦。从 captured.headers 里把 anon 这一条 Set-Cookie 剥掉再存：
      //   - live 响应到 client 仍然带 Set-Cookie（浏览器收到 cookie）
      //   - cached body + headers 不带 anon Set-Cookie（多用户共享 cache entry 安全）
      // cache key 走 ctx.experiments digest 隔离不同变体，保证不会跨变体串货。
      stripBootstrapAnonCookie(captured.headers);
      if (hasSetCookie(captured.headers)) {
        logger.info(
          `⏭️  ISR cache skip ${cacheKey} —— 响应含 Set-Cookie（用户态响应不可共享缓存）`
        );
        return;
      }

      // CSR shell / fallback 响应是最后一道自救，不是页面内容的可共享快照。
      // 一旦写进 ISR cache，后续正常请求可能 HIT 到降级壳，造成缓存污染。
      if (
        String(captured.headers['x-fallback-used'] || '').toLowerCase() === 'true' ||
        String(captured.headers['x-render-strategy'] || '').toLowerCase() === 'csr-shell'
      ) {
        logger.info(
          `⏭️  ISR cache skip ${cacheKey} —— 响应为 fallback/csr-shell（降级壳不可写入 ISR 缓存）`
        );
        return;
      }

      // 渲染期 Server Component 调用了 markUncacheable() —— 比如上游接口失败、
      // 渲染了降级 UI —— 跳过入缓存，避免错误内容被反复 HIT 回放
      if (isUncacheable()) {
        logger.info(
          `⏭️  ISR cache skip ${cacheKey} —— Server Component 调用了 markUncacheable()，本次响应正常返回但不写入 ISR 缓存`
        );
        return;
      }

      const tags = collectTags();
      const now = Date.now();
      const cached: CachedEntry = {
        body: captured.body,
        statusCode: captured.statusCode,
        headers: captured.headers,
        contentType: ct,
        storedAt: now,
        expiresAt: now + ttl * 1000,
        hardExpiresAt: now + (ttl + swr) * 1000,
        tags,
        pathTag: `${ctx.pathTagPrefix}${stripRscSuffix(stripQuery(_req.url || '/'))}`,
        staticSeedUntil:
          resolved.mode === 'ssg' && !(_req.url || '').includes('?')
            ? (() => {
                const info = ctx.staticSeedInfo?.(stripRscSuffix(stripQuery(_req.url || '/')));
                return info ? info.generatedAt + (ttl + swr) * 1000 : undefined;
              })()
            : undefined,
        nonceTemplate: ct.includes('text/html')
          ? compileCspNonceTemplate(
              String(captured.headers['content-security-policy'] || ''),
              captured.body
            )
          : undefined,
      };
      const recordAdmission = (stored: boolean) =>
        logger.debug(
          `ISR cache admission ${stored ? 'stored' : 'superseded'} ${cacheKey} (mode=${resolved.mode}, ttl=${ttl}s, swr=${swr}s, size=${captured.body.length}B)`
        );
      if (ctx.cache.coherence) {
        if (!renderLease) return;
        admission = ctx.cache.coherence
          .commit(cacheKey, cached, renderLease)
          .then(stored => {
            committed = stored;
            if (!stored && slot) slot.retry = true;
            recordAdmission(stored);
          })
          .catch(error => {
            logger.warn(`Response cache admission failed for ${cacheKey}`, error);
          });
      } else {
        ctx.cache.set(cacheKey, cached);
        recordAdmission(true);
      }

      // 本次是后台重验证：标记 in-flight 结束
      if (bgRevalidateKey) {
        ctx.revalidating.delete(bgRevalidateKey);
      }
    });

    next();
  });
}
