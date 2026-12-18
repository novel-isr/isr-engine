import type { CacheRenderLease } from '../cache/ResponseCacheBackend';
import { LRUCache } from 'lru-cache';
import type { IsrCacheStore } from './isrCacheStore';
import type { ISRConfig } from '../types';
import { Logger } from '../logger/Logger';
import {
  contentResponseTargets,
  registerInvalidator,
  type RevalidateTarget,
} from '@/rsc/revalidate';
import {
  invalidateContentCaches,
  type ContentPublication,
} from '@/defaults/runtime/contentRevalidation';
import { contentPathname, normalizePath, RSC_URL_POSTFIX, stripRscSuffix } from '@/utils/isrPath';
import type { IsrCacheMiddlewareOptions } from './cacheContracts';
const logger = Logger.getInstance();

/** invalidation 时间戳的 LRU 上限 —— inventory 端点暴露 “target → lastInvalidatedMs” */
const INVALIDATION_LOG_MAX = 1000;
export function connectInvalidation(
  cache: IsrCacheStore,
  options: IsrCacheMiddlewareOptions,
  config: Partial<ISRConfig> | undefined,
  cacheNamespace: string,
  cacheKeyPrefix: string
) {
  let appliedPublication: string | undefined;
  let observedPublication: string | undefined;
  let observedIncarnation: string | undefined;
  const state = {
    invalidationGeneration: 0,
    reconcileContent(lease: CacheRenderLease) {
      const { incarnation, contentRevision, previousContentRevision, contentPublication } = lease;
      if (incarnation === observedIncarnation && contentRevision === observedPublication) return;
      // The exact scopes suffice only when the notification covered the whole gap.
      if (
        (observedIncarnation !== undefined && observedIncarnation !== incarnation) ||
        (contentRevision !== undefined &&
          (!contentPublication ||
            contentPublication !== appliedPublication ||
            previousContentRevision !== observedPublication))
      ) {
        invalidateContentCaches();
      }
      observedIncarnation = incarnation;
      observedPublication = contentRevision;
    },
  };
  /**
   * target → 最近一次 invalidate 毫秒时间戳。给 inventory admin 端点暴露用。
   * key 形如 'path:/books/:id' / 'tag:books'，与 RevalidationError target 字符串一致。
   * LRU 上限防止 path/tag 唯一值暴增导致内存泄漏。
   */
  const invalidationLog = new LRUCache<string, number>({ max: INVALIDATION_LOG_MAX });

  const prepareInvalidation = (target: RevalidateTarget, durable: boolean): RevalidateTarget => {
    if (target.kind === 'path') {
      const pathname = contentPathname(target.value);
      target = { ...target, value: options.resolveInvalidationPath?.(pathname) ?? pathname };
    }
    // 不论清了多少条，都更新 invalidationLog —— inventory 端点能回答
    // “这个 target 上次被 revalidate 是什么时候”，即便本进程内没有匹配条目
    // （比如刚启动 / 或 entry 已经被 LRU 淘汰）。
    if (durable || !cache.coherence) state.invalidationGeneration++;
    invalidationLog.set(`${target.kind}:${target.value}`, Date.now());
    return target;
  };

  const staticSeedTag = options.staticSeed
    ? `__isr_path:${cacheNamespace}:__static_seed`
    : undefined;
  const responseTag = (target: RevalidateTarget) =>
    target.kind === 'path'
      ? `__isr_path:${cacheNamespace}:${stripRscSuffix(normalizePath(target.value))}`
      : target.value;

  const invalidateLocal = async (target: RevalidateTarget, durable = true): Promise<void> => {
    target = prepareInvalidation(target, durable);
    if (staticSeedTag) {
      if (!durable && cache.evictByTag) cache.evictByTag(staticSeedTag);
      else if (cache.invalidateByTag) await cache.invalidateByTag(staticSeedTag);
    }

    const tag = responseTag(target);
    if (!durable && cache.evictByTag) {
      cache.evictByTag(tag);
      return;
    }
    if (cache.invalidateByTag) {
      await cache.invalidateByTag(tag);
      return;
    }
    // Custom legacy stores without the explicit invalidation contract retain
    // their local enumeration semantics; built-in stores use the contract above.
    if (target.kind === 'path') {
      const normalized = normalizePath(target.value);
      const keys = [
        `${cacheKeyPrefix}GET:${normalized}`,
        `${cacheKeyPrefix}GET:${normalized}${RSC_URL_POSTFIX}`,
        `${cacheKeyPrefix}GET:${normalized}/${RSC_URL_POSTFIX}`,
        `${cacheKeyPrefix}HEAD:${normalized}`,
        `${cacheKeyPrefix}HEAD:${normalized}${RSC_URL_POSTFIX}`,
        `${cacheKeyPrefix}HEAD:${normalized}/${RSC_URL_POSTFIX}`,
      ];
      let cleared = 0;
      for (const key of Array.from(cache.keys())) {
        // 三种匹配：精确（无 query 无隔离后缀）、`?` 前缀（带 query）、`|` 前缀
        // （variant `|v=` / host `|h=` 隔离后缀）。失效语义对 variant/host 一律全清。
        if (keys.some(k => key === k || key.startsWith(`${k}?`) || key.startsWith(`${k}|`))) {
          if (cache.delete(key)) cleared++;
        }
      }
      logger.info(`🔁 ISR cache invalidate path=${normalized} → 清除 ${cleared} 条`);
    } else {
      let cleared = 0;
      for (const [key, entry] of Array.from(cache.entries())) {
        if (entry.tags.includes(target.value)) {
          cache.delete(key);
          cleared++;
        }
      }
      logger.info(
        `🔁 ISR cache invalidate tag=${target.value} → 精准清除 ${cleared} 条（按 tag 匹配）`
      );
    }
  };

  async function invalidatePublication(
    { id, scopes }: ContentPublication,
    durable = true
  ): Promise<void> {
    const targets = contentResponseTargets(scopes);
    if (!targets.length && !scopes.locales.length) return;
    appliedPublication = id;
    if (!targets.length) {
      // Dictionary changes also fence running renders that could have used old messages.
      if (durable || !cache.coherence) {
        state.invalidationGeneration++;
        if (durable) await cache.invalidateTags?.([], id);
      }
      return;
    }
    if (durable && cache.invalidateTags) {
      const tags = targets.map(target => responseTag(prepareInvalidation(target, durable)));
      if (staticSeedTag) tags.push(staticSeedTag);
      await cache.invalidateTags(tags, id);
      return;
    }
    const results = await Promise.allSettled(
      targets.map(target => invalidateLocal(target, durable))
    );
    const failures = results.flatMap(result =>
      result.status === 'rejected' ? [result.reason] : []
    );
    if (failures.length) throw new AggregateError(failures, 'Content response invalidation failed');
  }

  const protocol = cache.coherence ? 'response-v1' : undefined;
  const unregisterInvalidator = registerInvalidator(
    async target => {
      await invalidateLocal(target);
      await options.invalidationBus?.publish(protocol ? { ...target, protocol } : target);
    },
    async publication => {
      await invalidatePublication(publication);
      await options.invalidationBus?.publish({
        kind: 'content',
        value: publication.id,
        scopes: publication.scopes,
        ...(protocol && { protocol }),
      });
    },
    config?.runtime?.i18n
  );

  const unsubscribeBus = options.invalidationBus?.subscribe(async target => {
    const durable = target.protocol !== 'response-v1';
    if (target.kind === 'content') {
      invalidateContentCaches(target.scopes);
      await invalidatePublication({ id: target.value, scopes: target.scopes }, durable);
    } else {
      await invalidateLocal(target, durable);
    }
  });

  return { state, invalidationLog, unregisterInvalidator, unsubscribeBus };
}
