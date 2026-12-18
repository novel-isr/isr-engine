import { replayEntry } from './responseTransport';
import type { IsrCachedEntry } from './isrCacheStore';
import type { ServerResponse } from 'node:http';
import type { StaleReason } from './cacheContracts';
import type { HandleContext } from './cacheContext';
/** 单条缓存条目 —— 与 IsrCacheStore 对齐 */
type CachedEntry = IsrCachedEntry;

/** “最近失败” 窗口（毫秒）—— 在窗口内的 STALE 标记为 swr-bg-failed-recent */
const BG_FAILURE_RECENT_WINDOW_MS = 60_000;
/**
 * 重放已缓存条目到响应
 *
 * `staleReason` 仅在 status=STALE 时使用：
 *   - swr-fresh：刚进入 SWR 窗口，bg 还没启
 *   - swr-bg-pending：本进程已经在跑 bg revalidate（revalidating Set 命中）
 *   - swr-bg-failed-recent：上一次 bg revalidate 在 60s 内失败 / 超时
 *
 * 出参写到 X-Cache-Stale-Reason，让 SRE 在 Grafana / 浏览器 devtools 一眼区分
 * “正常 SWR 流量” 和 “上游持续故障，用户在持续看旧数据”。
 */
export function replayCachedEntry(
  ctx: HandleContext,
  res: ServerResponse,
  entry: CachedEntry,
  cacheKey: string,
  status: 'HIT' | 'STALE',
  staleReason?: StaleReason
): void {
  try {
    replayEntry(res, entry, cacheKey, status, staleReason);
  } catch (error) {
    ctx.cache.delete(cacheKey);
    throw error;
  }
}

/** 根据当前 ctx 状态推导 STALE 原因。同步、纯函数 —— 调一次就有答案。*/
export function deriveStaleReason(cacheKey: string, ctx: HandleContext, now: number): StaleReason {
  if (ctx.revalidating.has(cacheKey)) return 'swr-bg-pending';
  const lastFail = ctx.bgRevalidateFailures.get(cacheKey);
  if (lastFail !== undefined && now - lastFail < BG_FAILURE_RECENT_WINDOW_MS) {
    return 'swr-bg-failed-recent';
  }
  return 'swr-fresh';
}
