import type { ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { brotliCompress, constants, crc32, deflateRaw, gzip } from 'node:zlib';
import { LRUCache } from 'lru-cache';
import type { IsrCachedEntry } from '../plugin/isrCacheStore';
import { validateCspNonceTemplate, type CspNonceTemplate } from '../security/cspNonceTemplate';

const deflate = promisify(deflateRaw);
const compressGzip = promisify(gzip);
const compressBrotli = promisify(brotliCompress);
type Encoding = 'br' | 'gzip';
interface Representation {
  bytes: Buffer;
  slots?: number[];
}
type Encoder = (res: ServerResponse, entry: IsrCachedEntry, nonce?: string) => Buffer | undefined;
const encoder = Symbol('ISR replay encoder');
type ReplayResponse = ServerResponse & { [encoder]?: Encoder };

export function encodeCachedResponse(
  res: ReplayResponse,
  entry: IsrCachedEntry,
  nonce?: string
): Buffer | undefined {
  return res[encoder]?.(res, entry, nonce);
}

// One gzip member. Z_SYNC_FLUSH ends each static deflate segment on a byte boundary.
// A nonce occupies a non-final stored block (RFC 1951 §3.2.4), so it never enters
// the dictionary or the cached bytes. Only its payload and the gzip CRC change.
async function gzipTemplate(
  body: Buffer,
  template: CspNonceTemplate,
  level: number
): Promise<Representation> {
  const header = Buffer.from([31, 139, 8, 0, 0, 0, 0, 0, 0, 255]);
  const parts = [header];
  const slots: number[] = [];
  const width = template.nonce.length;
  let cursor = 0;
  let size = header.length;
  for (const offset of template.offsets) {
    if (offset > cursor) {
      const segment = await deflate(body.subarray(cursor, offset), {
        level,
        finishFlush: constants.Z_SYNC_FLUSH,
      });
      parts.push(segment);
      size += segment.length;
    }
    const block = Buffer.alloc(5 + width);
    block.writeUInt16LE(width, 1);
    block.writeUInt16LE(width ^ 0xffff, 3);
    slots.push(size + 5);
    parts.push(block);
    size += block.length;
    cursor = offset + width;
  }
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(body.length, 4);
  parts.push(await deflate(body.subarray(cursor), { level }), trailer);
  return { bytes: Buffer.concat(parts), slots };
}

async function prepare(
  entry: IsrCachedEntry,
  encoding: Encoding,
  level: number
): Promise<Representation | false> {
  if (entry.nonceTemplate) {
    const value = await gzipTemplate(entry.body, entry.nonceTemplate, level);
    // Independent blocks lose compression across nonce boundaries. Limit extra wire
    // bytes to 512 B or 5% of conventional gzip for larger pages, whichever is higher.
    const ordinary = await compressGzip(entry.body, { level });
    if (value.bytes.length > ordinary.length + Math.max(512, ordinary.length * 0.05)) return false;
    return value;
  }
  const bytes =
    encoding === 'gzip'
      ? await compressGzip(entry.body, { level })
      : await compressBrotli(entry.body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } });
  return { bytes };
}

// Leave quality values, wildcards and nonstandard headers to compression's negotiator.
function preferredEncoding(value: string | undefined): Encoding | undefined {
  if (!value || !/^[a-z0-9-]+(?:\s*,\s*[a-z0-9-]+)*$/i.test(value)) return;
  const tokens = value.toLowerCase().split(/\s*,\s*/);
  if (tokens.includes('br')) return 'br';
  if (tokens.includes('gzip')) return 'gzip';
}

/** Per middleware instance. Never hold a cache entry alive or persist wire bytes in L2. */
export function createReplayEncoder(threshold: number, level: number) {
  const keys = new WeakMap<IsrCachedEntry, Partial<Record<Encoding, symbol>>>();
  const cache = new LRUCache<symbol, Representation | false>({
    max: 256,
    maxSize: 8 * 1024 * 1024,
    sizeCalculation: v => (v ? v.bytes.length : 1),
  });
  const pending = new Set<symbol>();
  const encode: Encoder = (res, entry, nonce) => {
    const body = entry.body;
    const encoding = preferredEncoding(res.req?.headers['accept-encoding']);
    const template = entry.nonceTemplate;
    if (
      !encoding ||
      body.length < threshold ||
      body.length > 256 * 1024 ||
      res.statusCode !== 200 ||
      res.hasHeader('Content-Encoding') ||
      !/^text\/(html|x-component)\b/i.test(String(res.getHeader('Content-Type'))) ||
      /\bno-transform\b/i.test(String(res.getHeader('Cache-Control'))) ||
      (template &&
        (encoding !== 'gzip' ||
          !nonce ||
          nonce.length !== template.nonce.length ||
          template.offsets.length > 16 ||
          template.nonce.length > 128))
    )
      return;
    if (template && nonce) validateCspNonceTemplate(body, template, nonce);
    let variants = keys.get(entry);
    if (!variants) {
      variants = {};
      keys.set(entry, variants);
    }
    const key = (variants[encoding] ??= Symbol());
    const representation = cache.get(key);
    if (representation === false) return;
    if (!representation) {
      // Do not block a response on preparation or enqueue unbounded compression work.
      if (pending.size < 2 && !pending.has(key)) {
        pending.add(key);
        void prepare(entry, encoding, level)
          .then(value => {
            cache.set(key, value);
          })
          .catch(() => {
            /* Streaming compression remains available. */
          })
          .finally(() => pending.delete(key));
      }
      return;
    }
    let bytes = representation.bytes;
    if (representation.slots && template && nonce) {
      // Feed static spans and the replacement nonce directly to CRC32. This
      // avoids allocating an entire uncompressed HTML buffer for every hit.
      bytes = Buffer.from(bytes);
      let cursor = 0;
      let checksum = 0;
      for (let i = 0; i < representation.slots.length; i++) {
        const offset = template.offsets[i];
        if (offset > cursor) checksum = crc32(body.subarray(cursor, offset), checksum);
        checksum = crc32(nonce, checksum);
        bytes.write(nonce, representation.slots[i], 'ascii');
        cursor = offset + nonce.length;
      }
      if (cursor < body.length) checksum = crc32(body.subarray(cursor), checksum);
      bytes.writeUInt32LE(checksum, bytes.length - 8);
    }
    res.setHeader('Content-Encoding', encoding);
    res.setHeader('Content-Length', bytes.length);
    return bytes;
  };
  return (res: ReplayResponse) => {
    res[encoder] = encode;
  };
}
