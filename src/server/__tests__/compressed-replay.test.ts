import { afterEach, expect, it, vi } from 'vitest';
import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import {
  createCompressionMiddleware,
  createCspNonceMiddleware,
  createSecurityMiddleware,
} from '../middleware';
import { createIsrCacheHandler } from '../../plugin/isrCacheMiddleware';
import { revalidatePath } from '../../rsc/revalidate';

const close: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of close.splice(0)) await dispose();
});
const text = '中文🌍'.repeat(650);
const html = (version: number, nonce: string) =>
  `<main>${version}${text}</main><script nonce="${nonce}">${nonce}${nonce}</script>${text}`;
async function fixture() {
  const handler = createIsrCacheHandler({ renderMode: 'isr', revalidate: 3600 }, {});
  let renders = 0;
  const app = express();
  app.use(
    createCspNonceMiddleware(),
    createSecurityMiddleware(false),
    createCompressionMiddleware(),
    handler
  );
  app.get(/.*/, (req, res) => {
    renders++;
    if (req.path === '/no-transform') res.setHeader('Cache-Control', 'public, no-transform');
    if (req.path === '/repeated') {
      const repeated = Array.from({ length: 500 }, (_, i) => i.toString(36)).join('-');
      res.type('html').end(Array(8).fill(repeated).join(res.locals.cspNonce));
      return;
    }
    if (req.path.endsWith('_.rsc')) res.type('text/x-component').end(text);
    else res.type('html').end(html(renders, res.locals.cspNonce));
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  close.push(async () => {
    await handler.destroy();
    server.closeAllConnections();
    server.close();
  });
  return async (path: string, encoding = 'gzip') => {
    const res = await fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + path, {
      headers: { 'accept-encoding': encoding },
    });
    const body = await res.text();
    return {
      body,
      nonce: res.headers.get('content-security-policy')?.match(/'nonce-([^']+)'/)?.[1],
      encoding: res.headers.get('content-encoding'),
      length: res.headers.get('content-length'),
      vary: res.headers.get('vary'),
      cache: res.headers.get('x-cache-status'),
    };
  };
}
it('reuses gzip bytes with fresh nonces and drops the previous representation on invalidation', async () => {
  const get = await fixture();
  const first = await get('/page');
  expect(first.cache).toBe('MISS');
  await vi.waitFor(async () => {
    const hit = await get('/page');
    expect(hit.cache).toBe('HIT');
    expect(hit.encoding).toBe('gzip');
    expect(hit.length).toBeTruthy();
    expect(hit.vary).toContain('Accept-Encoding');
    expect(hit.body).toBe(html(1, hit.nonce!));
  });
  const replies = await Promise.all(Array.from({ length: 12 }, () => get('/page')));
  expect(new Set([first, ...replies].map(r => r.nonce)).size).toBe(13);
  for (const hit of replies) expect(hit.body).toBe(html(1, hit.nonce!));
  for (const encoding of ['identity', 'gzip;q=0, identity;q=1']) {
    const raw = await get('/page', encoding);
    expect(raw.encoding).toBeNull();
    expect(raw.body).toBe(html(1, raw.nonce!));
  }
  await revalidatePath('/page');
  const refreshed = await get('/page');
  expect(refreshed.cache).toBe('MISS');
  expect(refreshed.body).toBe(html(2, refreshed.nonce!));
  const next = await get('/page');
  expect(next.body).toBe(html(2, next.nonce!));
});
it('negotiates cached Flight separately for gzip, br and identity and honors no-transform', async () => {
  const get = await fixture();
  const initial = await get('/page_.rsc', 'identity');
  expect((await get('/page_.rsc')).nonce).not.toBe(initial.nonce);
  for (const [accepted, encoding] of [
    ['gzip, deflate', 'gzip'],
    ['gzip, deflate, br', 'br'],
    ['gzip', 'gzip'],
  ]) {
    await vi.waitFor(async () => {
      const hit = await get('/page_.rsc', accepted);
      expect(hit.cache).toBe('HIT');
      expect(hit.body).toBe(text);
      expect(hit.encoding).toBe(encoding);
      expect(hit.length).toBeTruthy();
    });
  }
  expect((await get('/page_.rsc', 'identity')).encoding).toBeNull();
  for (let i = 0; i < 4; i++) expect((await get('/no-transform')).encoding).toBeNull();
});

it('keeps streaming gzip when independent nonce segments would duplicate too much data', async () => {
  const get = await fixture();
  await get('/repeated');
  await get('/repeated');
  await new Promise(resolve => setTimeout(resolve, 100));
  const hit = await get('/repeated');
  expect(hit.encoding).toBe('gzip');
  expect(hit.length).toBeNull();
  expect(hit.body.split(hit.nonce!)).toHaveLength(8);
});
