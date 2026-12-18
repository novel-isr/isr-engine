import { positiveLimit, WorkQueue, type WorkLimits } from './workQueue';

export class OriginBusyError extends Error {
  constructor(readonly reason: 'timeout' | 'full') {
    super(`Origin queue ${reason}`);
    this.name = 'OriginBusyError';
  }
}

/** Share one limiter across independent loaders hitting the same upstream. */
export function createOriginLimiter(limits: WorkLimits = {}) {
  const maxActive = positiveLimit('maxActive', limits.maxActive ?? 16);
  const pool = new WorkQueue(
    {
      maxQueued: limits.maxQueued ?? 128,
      maxWaitMs: limits.maxWaitMs ?? 1000,
    },
    () => maxActive
  );
  return async function run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const ticket = pool.acquire(signal);
    const result = typeof ticket === 'string' ? ticket : await ticket;
    if (result === 'cancelled') throw signal?.reason;
    if (result !== 'admitted') throw new OriginBusyError(result);
    try {
      signal?.throwIfAborted();
      return await operation();
    } finally {
      pool.release();
    }
  };
}
