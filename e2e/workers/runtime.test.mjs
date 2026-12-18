import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

// Bundle public package entries before executing them in workerd.
const root = fileURLToPath(new URL('../../', import.meta.url));
const bundle = await build({
  absWorkingDir: root,
  entryPoints: ['e2e/workers/worker.ts'],
  bundle: true,
  platform: 'browser',
  format: 'esm',
  conditions: ['browser'],
  tsconfig: 'e2e/workers/tsconfig.json',
  outfile: 'worker.js',
  write: false,
  metafile: true,
});
assert(
  Object.keys(bundle.metafile.inputs).some(name => name.includes('dist/adapters/runtime/')),
  'Expected the shipped adapter export'
);
assert(
  Object.keys(bundle.metafile.inputs).some(name => name.includes('src/runtime/edge-context.ts')),
  'Expected the public source runtime export'
);
const [{ text: script }] = bundle.outputFiles;

function deferred() {
  let resolve;
  const promise = new Promise(done => {
    resolve = done;
  });
  return { promise, resolve };
}
async function bounded(promise, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), 15000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('public adapters in workerd', async () => {
  const overlap = deferred();
  const stream = deferred();
  const background = deferred();
  const backgroundDone = deferred();
  let arrivals = 0;
  async function handleHost(request) {
    switch (new URL(request.url).pathname) {
      case '/before-gate':
        if (++arrivals === 2) overlap.resolve();
        await overlap.promise;
        break;
      case '/stream-gate':
        await stream.promise;
        break;
      case '/background-gate':
        await background.promise;
        break;
      case '/background-done':
        backgroundDone.resolve();
        break;
      default:
        throw new Error(`Unexpected host request: ${request.url}`);
    }
    return new Response('ok');
  }

  const runtime = new Miniflare({
    cf: false,
    workers: [
      {
        config: {
          name: 'adapter-contract',
          compatibilityDate: '2026-07-30',
          compatibilityFlags: [],
          manifest: {
            mainModule: 'worker.js',
            modulesRoot: root,
            modules: { 'worker.js': { type: 'esm', contents: script } },
          },
          env: {
            MARKER: { type: 'text', value: 'workerd-binding' },
            HOST: { type: 'fetcher', handler: handleHost },
          },
          exports: {},
        },
        dev: {
          outboundService: {
            type: 'fetcher',
            handler() {
              throw new Error('Unexpected outbound network request');
            },
          },
        },
      },
    ],
  });

  try {
    await bounded(runtime.ready, 'workerd startup');
    const synchronous = await bounded(
      runtime.dispatchFetch('https://worker/synchronous'),
      'synchronous handler'
    );
    assert.equal(synchronous.status, 200);
    assert.equal(await bounded(synchronous.text(), 'synchronous body'), 'workerd-binding');
    await bounded(
      Promise.all(
        ['/concurrent/a', '/concurrent/b'].map(async path => {
          const response = await runtime.dispatchFetch(`https://worker${path}`);
          assert.equal(response.status, 200);
          assert.deepEqual(await response.json(), { path, marker: 'workerd-binding' });
        })
      ),
      'overlapping beforeFetch'
    );
    assert.equal(arrivals, 2);

    const streamed = await bounded(
      runtime.dispatchFetch('https://worker/stream'),
      'stream headers'
    );
    assert.equal(streamed.status, 200);
    stream.resolve(); // Only release the producer after fetch has returned its response.
    assert.equal(await bounded(streamed.text(), 'stream body'), 'workerd-binding');

    const scheduled = await bounded(
      runtime.dispatchFetch('https://worker/background'),
      'background response'
    );
    assert.equal(await bounded(scheduled.text(), 'background response body'), 'scheduled');
    background.resolve();
    await bounded(backgroundDone.promise, 'waitUntil completion');

    for (const path of ['/consumed', '/locked']) {
      const response = await bounded(
        runtime.dispatchFetch(`https://worker${path}`, { method: 'POST', body: 'payload' }),
        path
      );
      assert.equal(response.status, 500);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(await bounded(response.text(), `${path} body`), 'Internal Server Error');
    }
    console.log(
      'Official workerd: public entry identity, concurrent hooks, streaming, waitUntil and consumed/locked body errors verified.'
    );
  } finally {
    overlap.resolve();
    stream.resolve();
    background.resolve();
    await bounded(runtime.dispose(), 'workerd disposal');
  }
});
