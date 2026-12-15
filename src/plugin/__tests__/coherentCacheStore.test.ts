import { describe, expect, it } from 'vitest';
import type { ResponseCacheBackend } from '../../cache/ResponseCacheBackend';
import { createCoherentCacheStore } from '../coherentCacheStore';
import type { IsrCachedEntry } from '../isrCacheStore';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}
function fixture() {
  let closed = false;
  const lease = { incarnation: 'test', revision: '0' };
  const backend: ResponseCacheBackend = {
    maxTtlMs: 60_000,
    capture: async () => lease,
    read: async () => ({ lease }),
    commit: async () => true,
    invalidateTag: async () => undefined,
    remove: async () => undefined,
    clear: async () => undefined,
    destroy: async () => {
      closed = true;
    },
  };
  return {
    backend,
    lease,
    get closed() {
      return closed;
    },
  };
}
const response = (): IsrCachedEntry => ({
  body: Buffer.from('page'),
  statusCode: 200,
  contentType: 'text/html',
  headers: {},
  storedAt: Date.now(),
  expiresAt: Date.now() + 1000,
  hardExpiresAt: Date.now() + 2000,
  tags: ['posts'],
});

describe('coherent cache graceful shutdown', () => {
  it('waits for an in-flight commit before closing the backend', async () => {
    const f = fixture();
    const started = deferred<void>();
    const release = deferred<boolean>();
    f.backend.commit = async () => {
      started.resolve();
      return release.promise;
    };
    const store = createCoherentCacheStore({ backend: f.backend });
    const commit = store.coherence!.commit('GET:/page', response(), f.lease);
    await started.promise;
    const destroy = store.destroy();
    try {
      await Promise.resolve();
      expect(f.closed).toBe(false);
    } finally {
      release.resolve(true);
      await Promise.all([commit, destroy]);
    }
    expect(f.closed).toBe(true);
  });

  it('waits for durable invalidation before closing the backend', async () => {
    const f = fixture();
    const started = deferred<void>();
    const release = deferred<void>();
    f.backend.invalidateTag = async () => {
      started.resolve();
      await release.promise;
    };
    const store = createCoherentCacheStore({ backend: f.backend });
    const invalidation = store.invalidateByTag!('posts');
    await started.promise;
    const destroy = store.destroy();
    try {
      await Promise.resolve();
      expect(f.closed).toBe(false);
    } finally {
      release.resolve();
      await Promise.all([invalidation, destroy]);
    }
    expect(f.closed).toBe(true);
  });
});

it('shares same-turn reads only until dispatch and never joins an older remote read', async () => {
  const { backend, lease } = fixture();
  const delayed = deferred<void>();
  const started = deferred<void>();
  let reads = 0;
  backend.read = async () => {
    const n = ++reads;
    if (n === 1) {
      started.resolve();
      await delayed.promise;
    }
    return {
      lease,
      version: String(n),
      value: { ...response(), body: Buffer.from('page' + n).toString('base64') },
    };
  };
  const store = createCoherentCacheStore({ backend });
  const first = Promise.all(Array.from({ length: 25 }, () => store.getAsync!('key')));
  await started.promise;
  const fresh = await store.getAsync!('key');
  delayed.resolve();
  const initial = await first;
  expect(reads).toBe(2);
  expect(fresh?.body.toString()).toBe('page2');
  expect(new Set(initial).size).toBe(1);
  expect(initial[0]?.body.toString()).toBe('page1');
  await store.destroy();
});
it('does not spend local cache capacity on a duplicate base64 body', async () => {
  const { backend, lease } = fixture();
  backend.read = async key => ({
    lease,
    version: key,
    value: { ...response(), body: Buffer.alloc(4096).toString('base64') },
  });
  const store = createCoherentCacheStore({ backend, maxBytes: 12000 });
  await store.getAsync!('a');
  await store.getAsync!('b');
  expect(store.size).toBe(2);
  await store.destroy();
});

it('groups cold reads on separate microtasks of the same I/O turn before dispatch', async () => {
  const { backend, lease } = fixture();
  let reads = 0;
  backend.claim = async () => lease;
  backend.release = async () => {};
  backend.read = async () => {
    reads++;
    return { lease };
  };
  const store = createCoherentCacheStore({ backend });
  const first = store.getAsync!('key');
  await Promise.resolve();
  await Promise.all([first, store.getAsync!('key')]);
  expect(reads).toBe(1);
  await store.destroy();
});
