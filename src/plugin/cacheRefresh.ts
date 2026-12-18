import http, { type IncomingMessage } from 'node:http';
import { Logger } from '../logger/Logger';
import type { HandleContext } from './cacheContext';
const logger = Logger.getInstance();

/** 后台重验证请求的 sentinel 头，避免循环 */
export const BG_REVALIDATE_HEADER = 'x-isr-background-revalidate';

/** 预热请求的 sentinel 头，避免 HIT → prefetch → HIT → prefetch 二次自激 */
export const PREFETCH_HEADER = 'x-isr-prefetch';

/**
 * 后台发起一次内部 HTTP 请求，带 sentinel 头；中间件见到该头直接走 MISS 路径
 *
 * 生命周期保障：
 *   - bg 请求与响应自身有 error/end 监听，正常路径清 `revalidating`
 *   - 额外挂 `safetyTimer`（默认 30s），防止底层 socket hang / 上游永不响应导致
 *     `revalidating` 永不清，后续 STALE 请求不再触发重渲
 *   - 同时给 bgReq 挂 `setTimeout` + `destroy`，让 socket 层也能主动释放
 */
export function triggerBackgroundRevalidation(
  req: IncomingMessage,
  cacheKey: string,
  ctx: HandleContext
): void {
  if (ctx.revalidating.has(cacheKey)) {
    return;
  }
  ctx.revalidating.add(cacheKey);

  const path = req.url || '/';
  const hostname = req.socket.localAddress || '127.0.0.1';
  const port = req.socket.localPort || 80;

  let released = false;
  /**
   * release(success):
   *   success=true  → 清除 bgRevalidateFailures 中的失败标记（恢复正常）
   *   success=false → 写入失败时间戳，让后续 STALE 请求标记为 swr-bg-failed-recent
   * 任意路径只生效一次（released flag），多 listener 重复 release 安全。
   */
  const release = (success: boolean): void => {
    if (released) return;
    released = true;
    ctx.revalidating.delete(cacheKey);
    if (success) {
      ctx.bgRevalidateFailures.delete(cacheKey);
    } else {
      ctx.bgRevalidateFailures.set(cacheKey, Date.now());
    }
  };
  const safetyTimer = setTimeout(() => {
    logger.warn(`ISR bg revalidate ${cacheKey} 超时 ${ctx.bgTimeoutMs}ms，强制释放 in-flight`);
    release(false);
  }, ctx.bgTimeoutMs);
  if (typeof safetyTimer.unref === 'function') safetyTimer.unref();

  setImmediate(() => {
    try {
      const bgReq = http.request(
        {
          hostname: hostname || 'localhost',
          port,
          path,
          method: req.method === 'HEAD' ? 'HEAD' : 'GET',
          headers: {
            ...refreshHeaders(req, ctx),
            [BG_REVALIDATE_HEADER]: '1',
          },
          timeout: ctx.bgTimeoutMs,
        },
        bgRes => {
          bgRes.on('data', chunk => void chunk);
          bgRes.on('end', () => {
            clearTimeout(safetyTimer);
            // 5xx / 4xx 视为失败 —— cache 不会被新内容覆盖，下一个 STALE 请求应该
            // 知道 “上游有问题，看到的旧数据可能持续显示” 而不是 “一切正常”。
            const status = bgRes.statusCode ?? 0;
            const ok = status >= 200 && status < 400;
            release(ok);
            logger.debug(`♻️ ISR bg revalidate done ${cacheKey} (status=${status}, ok=${ok})`);
          });
          bgRes.on('error', () => {
            clearTimeout(safetyTimer);
            release(false);
          });
        }
      );
      bgReq.on('error', err => {
        clearTimeout(safetyTimer);
        logger.warn(`ISR bg revalidate ${cacheKey} 发起失败: ${(err as Error).message}`);
        release(false);
      });
      bgReq.on('timeout', () => {
        logger.warn(`ISR bg revalidate ${cacheKey} socket timeout`);
        bgReq.destroy();
      });
      bgReq.end();
    } catch (err) {
      clearTimeout(safetyTimer);
      logger.warn(`ISR bg revalidate ${cacheKey} 调度异常`, err);
      release(false);
    }
  });
}

/**
 * 异步预热相关路径 —— HIT 命中时调用。
 * 通过用户提供的 prefetchOnHit 回调拿到目标路径数组，对每个目标发起内部 HTTP 请求
 * （带 PREFETCH_HEADER sentinel），让 ISR 中间件按 MISS 路径自然填缓存。
 *
 * 防自激：sentinel header 在 HIT 时检测，不再触发二级预热
 * 防风暴：同目标在 prefetchCooldownMs 窗口内只触发一次
 * 防回压：每个目标用独立 setImmediate 调度，不阻塞调用者
 */
export function triggerPrefetch(
  req: IncomingMessage,
  sourcePath: string,
  sourceCacheKey: string,
  ctx: HandleContext
): void {
  const prefetchOnHit = ctx.prefetchOnHit;
  if (!prefetchOnHit) return;
  const hostname = req.socket.localAddress || '127.0.0.1';
  const port = req.socket.localPort || 80;

  setImmediate(async () => {
    let targets: string[] = [];
    try {
      const result = await prefetchOnHit({ path: sourcePath, cacheKey: sourceCacheKey });
      if (Array.isArray(result)) targets = result;
    } catch (err) {
      logger.warn(`ISR prefetch hook 执行失败 from=${sourcePath}`, err);
      return;
    }

    const now = Date.now();
    for (const target of targets) {
      if (typeof target !== 'string' || !target.startsWith('/')) continue;
      const lastFire = ctx.prefetchCooldown.get(target);
      if (lastFire && now - lastFire < ctx.prefetchCooldownMs) continue;
      ctx.prefetchCooldown.set(target, now);

      try {
        const prefetchReq = http.request(
          {
            hostname: hostname || 'localhost',
            port,
            path: target,
            method: 'GET',
            headers: {
              ...refreshHeaders(req, ctx),
              [PREFETCH_HEADER]: '1',
            },
            timeout: 15_000,
          },
          prefetchRes => {
            // 必须 drain 以让 socket 进入 keep-alive 池
            prefetchRes.on('data', chunk => void chunk);
            prefetchRes.on('end', () => {
              logger.debug(
                `🔥 ISR prefetch ${target} (status=${prefetchRes.statusCode}, from=${sourcePath})`
              );
            });
            prefetchRes.on('error', () => {
              /* 不要阻断主响应，吞掉 */
            });
          }
        );
        prefetchReq.on('error', err => {
          logger.warn(`ISR prefetch ${target} 发起失败: ${(err as Error).message}`);
        });
        prefetchReq.on('timeout', () => prefetchReq.destroy());
        prefetchReq.end();
      } catch (err) {
        logger.warn(`ISR prefetch ${target} 调度异常`, err);
      }
    }
  });
}

function refreshHeaders(req: IncomingMessage, ctx: HandleContext): Record<string, string> {
  const headers: Record<string, string> = {
    host: req.headers.host || 'localhost',
    'x-isr-internal-token': ctx.internalToken,
  };
  for (const name of ['cookie', 'accept', 'accept-language', 'x-forwarded-proto']) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  return headers;
}
