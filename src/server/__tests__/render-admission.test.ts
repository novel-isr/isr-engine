import { expect, it } from 'vitest';
import { createRenderQueue } from '../renderAdmission';
import { createOriginLimiter } from '../../utils/originLimiter';

it('reduces pressure without interrupting admitted work and recovers below the low watermark', () => {
  let time = 0;
  let rss = 50;
  const pool = createRenderQueue(
    { maxActive: 8, maxQueued: 0, rssBudgetMiB: 100 },
    () => time,
    () => ({ ...process.memoryUsage(), rss: rss * 1024 * 1024 })
  );
  for (let i = 0; i < 8; i++) expect(pool.acquire()).toBe('admitted');
  rss = 95;
  time = 1000;
  for (let i = 0; i < 4; i++) pool.release();
  expect(pool.acquire()).toBe('full');
  rss = 80;
  time = 2000;
  expect(pool.acquire()).toBe('full');
  rss = 60;
  time = 3000;
  expect(pool.acquire()).toBe('admitted');
  expect(pool.acquire()).toBe('full');
  for (let i = 0; i < 5; i++) pool.release();
  expect(pool.active).toBe(0);
});

it('immediately frees a cancelled FIFO slot and releases a failed operation', async () => {
  const limit = createOriginLimiter({ maxActive: 1, maxQueued: 1 });
  let finish!: () => void;
  const active = limit(
    () =>
      new Promise<void>(resolve => {
        finish = resolve;
      })
  );
  const cancel = new AbortController();
  const pending = limit(async () => {
    throw new Error('must not start');
  }, cancel.signal);
  cancel.abort();
  const second = limit(async () => {
    throw new Error('upstream');
  });
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  finish();
  await active;
  await expect(second).rejects.toThrow('upstream');
  expect(await limit(async () => 42)).toBe(42);
});

it('rejects invalid limits at startup', () => {
  for (const limits of [
    { maxActive: 0 },
    { maxQueued: -1 },
    { maxWaitMs: Infinity },
    { rssBudgetMiB: NaN },
  ]) {
    expect(() => createRenderQueue(limits)).toThrow(RangeError);
  }
});
