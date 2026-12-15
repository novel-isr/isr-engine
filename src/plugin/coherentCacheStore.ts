import { LRUCache } from 'lru-cache';
import type {
  CacheRenderLease,
  ResponseCacheBackend,
  ResponseCacheSnapshot,
} from '../cache/ResponseCacheBackend';
import type { IsrCachedEntry, IsrCacheStore } from './isrCacheStore';

type SerializedEntry = Omit<IsrCachedEntry, 'body'> & { body: string };
interface LocalSnapshot extends ResponseCacheSnapshot {
  // The backend echoes the supplied value by reference for an unchanged version.
  value: IsrCachedEntry;
}

function decode(value: unknown): IsrCachedEntry | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const entry = value as SerializedEntry;
  if (
    typeof entry.body !== 'string' ||
    !Array.isArray(entry.tags) ||
    entry.tags.some(tag => typeof tag !== 'string') ||
    !Number.isFinite(entry.hardExpiresAt) ||
    !Number.isFinite(entry.expiresAt) ||
    !Number.isFinite(entry.storedAt) ||
    typeof entry.contentType !== 'string' ||
    !Number.isInteger(entry.statusCode) ||
    !entry.headers ||
    typeof entry.headers !== 'object'
  )
    throw new Error('invalid coherent response cache entry');
  return { ...entry, body: Buffer.from(entry.body, 'base64') };
}

/** Remote validation is mandatory; pub/sub is an eviction hint, never a read authority. */
export function createCoherentCacheStore({
  backend,
  max = 1000,
  maxBytes = 64 * 1024 * 1024,
}: {
  backend: ResponseCacheBackend;
  max?: number;
  maxBytes?: number;
}): IsrCacheStore & { readonly coherence: NonNullable<IsrCacheStore['coherence']> } {
  const local = new LRUCache<string, LocalSnapshot>({
    max,
    maxSize: maxBytes,
    sizeCalculation: snapshot => snapshot.value.body.byteLength + 1024,
  });
  const pending = new Set<Promise<unknown>>();
  let generation = 0;
  let destroyed = false;
  function track<T>(task: Promise<T>): Promise<T> {
    pending.add(task);
    void task.finally(() => pending.delete(task)).catch(() => undefined);
    return task;
  }
  function evictByTag(tag: string) {
    generation++;
    for (const [key, snapshot] of Array.from(local.entries())) {
      if (snapshot.value.tags.includes(tag) || snapshot.value.pathTag === tag) local.delete(key);
    }
  }
  function invalidate(tags: readonly string[], run: () => Promise<void>): Promise<void> {
    if (destroyed) return Promise.reject(new Error('response cache is closed'));
    const evict = () => tags.forEach(evictByTag);
    evict();
    return track(run().finally(evict));
  }
  const claim = backend.claim?.bind(backend);
  const renew = backend.renew?.bind(backend);
  const release = backend.release?.bind(backend);
  const invalidateTags = backend.invalidateTags?.bind(backend);
  async function commitValue(
    key: string,
    entry: IsrCachedEntry,
    lease: CacheRenderLease,
    seed = false
  ) {
    if (destroyed) return false;
    const value: SerializedEntry = { ...entry, body: entry.body.toString('base64') };
    const ttl = Math.floor(entry.hardExpiresAt - Date.now());
    if (ttl <= 0) return false;
    const admission = seed ? backend.seed?.bind(backend) : backend.commit.bind(backend);
    if (!admission) return false;
    const stored = await admission(
      key,
      value,
      lease,
      [...entry.tags, ...(entry.pathTag ? [entry.pathTag] : [])],
      ttl,
      entry.staticSeedUntil
    );
    // Do not publish an unvalidated local value after the remote CAS. A different
    // pod may already have invalidated or replaced it before this await resumes.
    local.delete(key);
    return stored;
  }
  const commit = (key: string, entry: IsrCachedEntry, lease: CacheRenderLease) =>
    track(commitValue(key, entry, lease));
  function background(task: Promise<unknown>) {
    void track(task).catch(error =>
      console.warn('[isr-cache:coherent] background operation failed', error)
    );
  }
  const validating = new Map<string, Promise<IsrCachedEntry | undefined>>();
  const reads = new Map<
    string,
    { generation: number; task: Promise<IsrCachedEntry | undefined> }
  >();
  async function read(key: string, readGeneration: number) {
    let cached = local.get(key);
    if (cached && Date.now() >= cached.value.hardExpiresAt) {
      local.delete(key);
      cached = undefined;
    }
    const snapshot = await backend.read(key, cached);
    if (destroyed || readGeneration !== generation) return undefined;
    if (cached && cached.version === snapshot.version && cached.value === snapshot.value) {
      if (Date.now() < cached.value.hardExpiresAt) return cached.value;
      local.delete(key);
      return undefined;
    }
    const entry = decode(snapshot.value);
    if (!entry || Date.now() >= entry.hardExpiresAt) {
      local.delete(key);
      return undefined;
    }
    local.set(key, { ...snapshot, value: entry });
    return entry;
  }
  return {
    backend: 'hybrid',
    coherence: {
      ...(claim &&
        release && {
          claim: (key: string, ttlMs: number) =>
            destroyed
              ? Promise.reject(new Error('response cache is closed'))
              : track(claim(key, ttlMs)),
          ...(renew && {
            renew: (key: string, lease: CacheRenderLease, ttlMs: number) =>
              destroyed ? Promise.resolve(false) : track(renew(key, lease, ttlMs)),
          }),
          release: (key: string, lease: CacheRenderLease) =>
            destroyed ? Promise.resolve() : track(release(key, lease)),
        }),
      beginRender: () => {
        if (destroyed) return Promise.reject(new Error('response cache is closed'));
        return track(backend.capture());
      },
      commit,
      seed: (key, entry, lease) => track(commitValue(key, entry, lease, true)),
    },
    get: () => undefined,
    getAsync(key) {
      if (destroyed) return Promise.resolve(undefined);
      const queued = reads.get(key);
      if (queued && queued.generation === generation) return queued.task;
      const readGeneration = generation;
      // Coalesce callers waiting for dispatch, not reads already sent. A new request
      // after a remote publication must never join an older in-flight validation.
      // Only cold or contended keys wait until the end of the I/O turn. A
      // solitary warm hit still dispatches immediately in the next microtask.
      const defer = claim && (!local.has(key) || validating.has(key));
      const ready = defer ? new Promise<void>(resolve => setImmediate(resolve)) : Promise.resolve();
      const task = track(
        ready.then(() => {
          if (reads.get(key)?.task === task) reads.delete(key);
          if (destroyed || generation !== readGeneration) return;
          const check = read(key, readGeneration);
          if (claim) {
            validating.set(key, check);
            const done = () => {
              if (validating.get(key) === check) validating.delete(key);
            };
            void check.then(done, done);
          }
          return check;
        })
      );
      reads.set(key, { generation, task });
      return task;
    },
    set(key, entry) {
      background(backend.capture().then(lease => commit(key, entry, lease)));
    },
    delete(key) {
      generation++;
      const hit = local.delete(key);
      background(backend.remove(key));
      return hit;
    },
    evictByTag,
    invalidateByTag(tag) {
      return invalidate([tag], () => backend.invalidateTag(tag));
    },
    ...(invalidateTags && {
      invalidateTags: (tags, publicationId) =>
        invalidate(tags, () => invalidateTags(tags, publicationId)),
    }),
    clear() {
      generation++;
      local.clear();
      background(backend.clear());
    },
    *entries() {
      for (const [key, snapshot] of local.entries()) {
        yield [key, snapshot.value] as [string, IsrCachedEntry];
      }
    },
    keys: () => local.keys(),
    get size() {
      return local.size;
    },
    get max() {
      return local.max;
    },
    async inspectL2(limit) {
      return backend.inspect ? backend.inspect(limit) : [];
    },
    async destroy() {
      destroyed = true;
      generation++;
      local.clear();
      await Promise.allSettled(Array.from(pending));
      await backend.destroy();
    },
  };
}
