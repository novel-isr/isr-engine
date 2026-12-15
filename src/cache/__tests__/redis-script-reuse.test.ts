import { it, expect, vi } from 'vitest';
import type Redis from 'ioredis';
import { RedisResponseCacheBackend } from '../RedisResponseCacheBackend';
it('reuses a loaded script and recovers once when Redis forgets it', async () => {
  const result = ['inc', '0', 'miss'];
  const redis = {
    eval: vi.fn().mockResolvedValue(result),
    evalsha: vi.fn().mockResolvedValue(result),
  };
  const backend = new RedisResponseCacheBackend(async () => redis as unknown as Redis, 'test');
  await backend.read('a');
  await backend.read('b');
  expect(redis.evalsha).toHaveBeenCalled();
  redis.evalsha.mockRejectedValueOnce(new Error('NOSCRIPT No matching script'));
  const previous = redis.eval.mock.calls.length;
  await backend.read('c');
  expect(redis.eval).toHaveBeenCalledTimes(previous + 1);
  redis.evalsha.mockRejectedValueOnce(new Error('lost connection'));
  await expect(backend.read('c')).rejects.toThrow('lost connection');
  expect(redis.eval).toHaveBeenCalledTimes(previous + 1);
});
