import { l2ReadTimeoutsTotal } from '../metrics/PromMetrics';
import { Logger } from '../logger/Logger';
import type { HandleContext } from './cacheContext';
const logger = Logger.getInstance();

// Keep the in-memory HIT path synchronous. Only a shared cache miss reaches here.
export async function readSharedEntry(ctx: HandleContext, key: string) {
  try {
    if (ctx.cache.getAsync)
      return await raceWithTimeout(ctx.cache.getAsync(key), ctx.l2ReadTimeoutMs, () =>
        l2ReadTimeoutsTotal.inc()
      );
  } catch (error) {
    logger.warn(`ISR cache L2 read 失败 ${key}: ${(error as Error)?.message}`);
  }
}

/**
 * 带超时的异步读：超时返回 undefined（按 cache miss 处理），不抛错。
 * 原始 promise 的后续 resolve/reject 不会再影响流程。
 *
 * `onTimeout` 回调仅在 “timer 真触发，原 promise 还没 resolve” 时调用一次 ——
 * 让上层把 “伪 miss”（L2 抖动）和 “真 miss”（数据没缓存）区分开计 metric。
 * 原 promise 自身 resolve(undefined) / reject 不算超时，不触发回调。
 */
export function raceWithTimeout<T>(
  p: Promise<T>,
  ms: number,
  onTimeout?: () => void
): Promise<T | undefined> {
  if (!(ms > 0)) return p as Promise<T | undefined>;
  return new Promise<T | undefined>(resolve => {
    let settled = false;
    const settle = (value: T | undefined): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      try {
        onTimeout?.();
      } catch {
        /* metric 回调异常不能影响请求路径 */
      }
      settle(undefined);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    p.then(
      value => {
        clearTimeout(timer);
        settle(value);
      },
      () => {
        clearTimeout(timer);
        settle(undefined);
      }
    );
  });
}
