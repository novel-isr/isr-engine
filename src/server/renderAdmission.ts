import { getHeapStatistics } from 'node:v8';
import { positiveLimit, WorkQueue, type WorkLimits } from '../utils/workQueue';

export interface RenderLimits extends WorkLimits {
  /** Optional soft RSS budget. The heap guard also works without an RSS budget. */
  rssBudgetMiB?: number;
}

/** Multiplicative decrease under pressure, gradual recovery below a lower watermark. */
export function createRenderQueue(
  limits: RenderLimits = {},
  now = () => performance.now(),
  sample = () => process.memoryUsage()
) {
  const maximum = positiveLimit('maxActive', limits.maxActive ?? 96);
  const rssBudget =
    limits.rssBudgetMiB === undefined
      ? Infinity
      : positiveLimit('rssBudgetMiB', limits.rssBudgetMiB) * 1024 * 1024;
  const heapBudget = getHeapStatistics().heap_size_limit;
  const floor = Math.max(1, Math.ceil(maximum / 8));
  let target = maximum;
  let nextSample = 0;
  const capacity = () => {
    const time = now();
    if (time >= nextSample) {
      nextSample = time + 1000;
      const memory = sample();
      const usage = Math.max(memory.heapUsed / heapBudget, memory.rss / rssBudget);
      if (usage >= 0.9) target = Math.max(floor, Math.floor(target / 2));
      else if (usage < 0.75) target = Math.min(maximum, target + Math.ceil(maximum / 16));
    }
    return target;
  };
  return new WorkQueue(
    {
      maxQueued: limits.maxQueued ?? 1024,
      maxWaitMs: limits.maxWaitMs ?? 5000,
    },
    capacity,
    16
  );
}
