export interface WorkLimits {
  /** Maximum jobs running concurrently. */
  maxActive?: number;
  /** Waiting jobs only, zero for immediate rejection. */
  maxQueued?: number;
  /** Maximum wait before starting work, in milliseconds. */
  maxWaitMs?: number;
}

export type Admission = 'admitted' | 'full' | 'timeout' | 'cancelled';

type Waiter = {
  finish: (result: Admission) => void;
  deadline: number;
};

export function positiveLimit(name: string, value: number, min = 1) {
  if (!Number.isSafeInteger(value) || value < min || value > 2147483647) {
    throw new RangeError(`${name} must be an integer between ${min} and 2147483647`);
  }
  return value;
}

/** FIFO admission. Resume in the caller's async context, never execute a job in the releaser's context. */
export class WorkQueue {
  private readonly pending = new Set<Waiter>();
  private readonly maxQueued: number;
  private readonly maxWaitMs: number;
  private running = 0;
  private scheduled = false;
  private remaining: number;

  constructor(
    limits: Required<Omit<WorkLimits, 'maxActive'>>,
    private readonly capacity: () => number,
    private readonly batch = Infinity
  ) {
    this.maxQueued = positiveLimit('maxQueued', limits.maxQueued, 0);
    this.maxWaitMs = positiveLimit('maxWaitMs', limits.maxWaitMs);
    this.remaining = batch;
  }

  get active() {
    return this.running;
  }
  get queued() {
    return this.pending.size;
  }

  private schedule() {
    if (this.scheduled || this.batch === Infinity) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.remaining = this.batch;
      this.drain();
    });
  }

  private start() {
    this.running++;
    this.remaining--;
    this.schedule();
  }

  private drain() {
    for (const waiter of this.pending) {
      if (!this.remaining || this.running >= this.capacity()) break;
      if (performance.now() >= waiter.deadline) {
        waiter.finish('timeout');
        continue;
      }
      this.start();
      waiter.finish('admitted');
    }
  }

  acquire(signal?: AbortSignal): Admission | Promise<Admission> {
    if (signal?.aborted) return 'cancelled';
    if (!this.pending.size && this.remaining && this.running < this.capacity()) {
      this.start();
      return 'admitted';
    }
    if (this.pending.size >= this.maxQueued) return 'full';
    return new Promise(resolve => {
      const cancel = () => waiter.finish('cancelled');
      const timer = setTimeout(() => waiter.finish('timeout'), this.maxWaitMs);
      const waiter: Waiter = {
        deadline: performance.now() + this.maxWaitMs,
        finish: result => {
          if (!this.pending.delete(waiter)) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
          resolve(result);
        },
      };
      this.pending.add(waiter);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  release() {
    this.running--;
    if (this.pending.size) this.drain();
  }
}
