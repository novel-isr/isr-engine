import type { ServerResponse } from 'node:http';
import { isUint8Array } from 'node:util/types';
import { encodeCachedResponse } from '../server/compressedReplay';
import { instantiateCspNonceTemplate } from '../security/cspNonceTemplate';
import { Logger } from '../logger/Logger';
import type { IsrCachedEntry as CachedEntry } from './isrCacheStore';
import type { StaleReason } from './isrCacheMiddleware';

const logger = Logger.getInstance();

export function replayEntry(
  res: ServerResponse,
  entry: CachedEntry,
  cacheKey: string,
  status: 'HIT' | 'STALE',
  staleReason?: StaleReason
): void {
  res.statusCode = entry.statusCode;
  const freshPolicy = String(res.getHeader('content-security-policy') || '');
  const cachedPolicy = String(entry.headers['content-security-policy'] || '');
  const freshNonce = freshPolicy.match(/'nonce-([^']+)'/)?.[1];
  const oldNonce = cachedPolicy.match(/'nonce-([^']+)'/)?.[1];
  // Flight has no HTML nonce slots, but its policy must also be request-local.
  const refreshPolicy = !!(freshNonce && oldNonce);
  const refreshNonce = refreshPolicy && entry.contentType.includes('text/html');
  if (refreshNonce && oldNonce) {
    if (entry.nonceTemplate && entry.nonceTemplate.nonce !== oldNonce) {
      throw new Error('Cached nonce template does not match its security policy');
    }
    if (!entry.nonceTemplate && entry.body.includes(Buffer.from(oldNonce, 'ascii'))) {
      throw new Error('Nonce-bound cached response is missing its template metadata');
    }
  }
  for (const [name, value] of Object.entries(entry.headers)) {
    const lower = name.toLowerCase();
    if (
      lower === 'x-cache-status' ||
      lower === 'x-cache-key' ||
      lower === 'x-cache-age' ||
      lower === 'x-cache-stale-reason' ||
      lower === 'content-length' ||
      (lower === 'content-security-policy' && refreshPolicy)
    ) {
      continue;
    }
    try {
      if (lower === 'server-timing')
        res.appendHeader(name, typeof value === 'number' ? String(value) : value);
      else res.setHeader(name, value);
    } catch {
      // 某些头只能在写之前设置；失败忽略
    }
  }
  res.setHeader('X-Cache-Status', status);
  res.setHeader('X-Cache-Key', cacheKey);
  res.setHeader('X-Cache-Age', String(Math.floor((Date.now() - entry.storedAt) / 1000)));
  if (status === 'STALE' && staleReason) {
    res.setHeader('X-Cache-Stale-Reason', staleReason);
  }
  const nonce = refreshNonce ? freshNonce : undefined;
  const encoded = encodeCachedResponse(res, entry, nonce);
  res.end(
    encoded ??
      (nonce && entry.nonceTemplate
        ? instantiateCspNonceTemplate(entry.body, entry.nonceTemplate, nonce)
        : entry.body)
  );
}

interface Captured {
  body: Buffer;
  statusCode: number;
  headers: Record<string, string | number | string[]>;
  /** 累计字节超过 maxBytes 时为 true —— 调用方应跳过入缓存。已写到 client 的字节不受影响。*/
  overflow: boolean;
}

/**
 * 监听 res.write/end 累积响应字节，结束时通过 onFinish 回调出 body + 头给入缓存逻辑。
 *
 * 内存保护：累计 size 超过 `maxBytes` 立刻**丢弃 chunks 数组并标记 overflow**，
 * 此后写入的字节仍正常推送到 client（不影响响应），但不再驻留。这样：
 *   - 慢 client + 巨型响应不会让 Node 堆持续膨胀
 *   - 并发 MISS 多份巨响应不会叠加 OOM
 *
 * `maxBytes <= 0` 时禁用上限（保留旧行为）。
 */
export function captureAndStore(
  res: ServerResponse,
  maxBytes: number,
  cacheKey: string,
  onFinish: (captured: Captured) => void
): void {
  let chunks: Buffer[] | null = [];
  let totalBytes = 0;
  let overflow = false;
  let captureEnded = false;
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);

  const ingest = (chunk: unknown, encoding: unknown): void => {
    if (!chunk || overflow) return;
    let buf: Buffer;
    if (typeof chunk === 'string') {
      buf = Buffer.from(
        chunk,
        typeof encoding === 'string' ? (encoding as BufferEncoding) : undefined
      );
    } else if (isUint8Array(chunk)) {
      buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    } else {
      return;
    }
    totalBytes += buf.length;
    if (maxBytes > 0 && totalBytes > maxBytes) {
      overflow = true;
      chunks = null; // 释放已累积的字节给 GC
      logger.info(
        `⏭️  ISR cache skip ${cacheKey} —— 响应大小 ${totalBytes}B 超过 maxCachedBodyBytes=${maxBytes}B（不入缓存，但响应正常发往 client）`
      );
      return;
    }
    // overflow=false 路径：chunks 必非 null（chunks=null 仅发生在 overflow=true 分支）
    if (chunks) chunks.push(buf);
  };

  res.write = function patchedWrite(...args: unknown[]): boolean {
    if (!captureEnded && !res.destroyed && !res.writableEnded) ingest(args[0], args[1]);
    return (originalWrite as (...a: unknown[]) => boolean)(...args);
  } as typeof res.write;

  res.end = function patchedEnd(...args: unknown[]): ServerResponse {
    const shouldCapture = !captureEnded && !res.destroyed && !res.writableEnded;
    if (shouldCapture) {
      ingest(args[0], args[1]);
      // Compression can still be flushing after the application has ended the response.
      captureEnded = true;
    }
    // Preserve Node's complete argument list, including end(callback) and end().
    const response = (originalEnd as (...a: unknown[]) => ServerResponse)(...args);
    if (!shouldCapture || res.destroyed) return response;
    try {
      // 由于 cache 中间件在 compression 之后挂载，res.write 拦截到的 chunk 是 *压缩前*
      // 的原始字节，但 res.getHeaders() 此时已经包含了 compression 添加的 content-encoding /
      // content-length。直接保存这两个头会导致 replay 时 "原始字节 + 压缩头" 的不匹配
      // （浏览器报 ERR_CONTENT_DECODING_FAILED）。
      // 这里在 store 时就剥离这两项，让 replay 时下游 compression 中间件根据当前请求的
      // Accept-Encoding 重新协商压缩。
      const headers = { ...(res.getHeaders() as Record<string, string | number | string[]>) };
      delete headers['content-encoding'];
      delete headers['Content-Encoding'];
      delete headers['content-length'];
      delete headers['Content-Length'];
      // Browser navigation traces belong to the live request, never the cached response.
      const timings = headers['server-timing'];
      if (timings !== undefined) {
        const metrics = (Array.isArray(timings) ? timings : [String(timings)])
          .map(value =>
            value.replace(/(?:^|,\s*)isrtrace;desc="[0-9a-z-]+"(?=,|$)/gi, '').replace(/^,\s*/, '')
          )
          .filter(Boolean);
        if (metrics.length) headers['server-timing'] = metrics;
        else delete headers['server-timing'];
      }

      // overflow=false 路径上 chunks 必非 null —— 用 ?? [] 让类型系统能证明
      const safeChunks = chunks ?? [];
      onFinish({
        body: overflow
          ? Buffer.alloc(0)
          : safeChunks.length === 1
            ? safeChunks[0]
            : Buffer.concat(safeChunks),
        statusCode: res.statusCode,
        headers,
        overflow,
      });
    } catch (err) {
      logger.warn('ISR cache 存储回调异常:', err);
    }
    return response;
  } as typeof res.end;
}
