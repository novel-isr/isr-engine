import { expect, it } from 'vitest';
import express from 'express';
import { renderActive, renderWaiting, renderRejections } from '../../metrics/PromMetrics';
import { request } from 'node:http';
import {
  nodeToWebRequest,
  createProductionRequestHandler,
  createProductionJsonMiddleware,
} from '../productionRuntime';

async function serve(app: ReturnType<typeof express>, check: (url: string) => Promise<void>) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    await check(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

it('uses only explicitly trusted proxy protocol and validates the selected chain token', async () => {
  for (const trust of [false, 'loopback', '192.0.2.0/24', 1]) {
    const app = express();
    app.set('trust proxy', trust);
    app.get('/', (req, res) => res.send(nodeToWebRequest(req).url));
    await serve(app, async url => {
      for (const forwarded of [
        'https, http',
        '  https , http',
        'HTTPS, HTTP',
        'javascript, https',
      ]) {
        const response = await fetch(url, {
          headers: { 'x-forwarded-proto': forwarded, 'x-forwarded-host': 'spoof.invalid' },
        });
        expect(response.status).toBe(200);
        const protocol =
          (trust === 'loopback' || trust === 1) && !forwarded.startsWith('javascript')
            ? 'https:'
            : 'http:';
        expect(await response.text()).toBe(url.replace('http:', protocol) + '/');
      }
    });
  }
});

it('aborts a slow Fetch handler when the client disconnects before response headers', async () => {
  const app = express();
  const errors: unknown[] = [];
  let started!: () => void;
  const ready = new Promise<void>(resolve => {
    started = resolve;
  });
  let observed!: () => void;
  const aborted = new Promise<void>(resolve => {
    observed = resolve;
  });
  app.use(
    createProductionRequestHandler(
      async req => {
        started();
        await new Promise<void>(resolve =>
          req.signal.addEventListener(
            'abort',
            () => {
              observed();
              resolve();
            },
            { once: true }
          )
        );
        throw req.signal.reason;
      },
      error => {
        errors.push(error);
      }
    )
  );
  await serve(app, async url => {
    const client = request(url);
    client.on('error', () => {});
    client.end();
    await ready;
    client.destroy();
    await expect(
      Promise.race([
        aborted,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('handler stayed alive')), 500)
        ),
      ])
    ).resolves.toBeUndefined();
    await new Promise(resolve => setImmediate(resolve));
    expect(errors).toEqual([]);
  });
});

it('does not abort a completed GET or parsed POST, including deferred handler work', async () => {
  const app = express();
  const signals: AbortSignal[] = [];
  app.use(createProductionJsonMiddleware());
  app.use(
    createProductionRequestHandler(
      async req => {
        signals.push(req.signal);
        await new Promise(resolve => setTimeout(resolve, 10));
        return new Response('done');
      },
      error => {
        throw error;
      }
    )
  );
  await serve(app, async url => {
    for (const method of ['GET', 'POST']) {
      expect(
        await (
          await fetch(url, {
            method,
            ...(method === 'POST'
              ? { headers: { 'content-type': 'application/json' }, body: '{}' }
              : {}),
          })
        ).text()
      ).toBe('done');
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(signals.map(signal => signal.aborted)).toEqual([false, false]);
  });
});

it('cancels a response returned after disconnect and removes lifecycle listeners', async () => {
  const app = express();
  let entered!: () => void;
  const ready = new Promise<void>(resolve => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let cancelled!: () => void;
  const cancellation = new Promise<void>(resolve => {
    cancelled = resolve;
  });
  let incoming!: express.Request;
  let outgoing!: express.Response;
  let baseline!: number[];
  app.use((req, res, next) => {
    incoming = req;
    outgoing = res;
    baseline = [
      req.listenerCount('aborted'),
      res.listenerCount('close'),
      res.listenerCount('finish'),
    ];
    next();
  });
  app.use(
    createProductionRequestHandler(
      async () => {
        entered();
        await gate;
        return new Response(new ReadableStream({ cancel: cancelled }));
      },
      error => {
        throw error;
      }
    )
  );
  await serve(app, async url => {
    const client = request(url);
    client.on('error', () => {});
    client.end();
    await ready;
    client.destroy();
    // Wait for the server socket to observe disconnect before releasing the handler.
    await new Promise<void>(resolve => outgoing.once('close', resolve));
    release();
    await cancellation;
    expect(incoming.listenerCount('aborted')).toBe(baseline[0]);
    expect(outgoing.listenerCount('close')).toBeLessThanOrEqual(baseline[1]);
    expect(outgoing.listenerCount('finish')).toBeLessThanOrEqual(baseline[2]);
  });
});

it('aborts the Request and cancels its streamed response after headers were sent', async () => {
  const app = express();
  let signal!: AbortSignal;
  let cancelled!: () => void;
  const cancellation = new Promise<void>(resolve => {
    cancelled = resolve;
  });
  const errors: unknown[] = [];
  app.use(
    createProductionRequestHandler(
      async req => {
        signal = req.signal;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('first chunk'));
            },
            cancel: cancelled,
          })
        );
      },
      error => {
        errors.push(error);
      }
    )
  );
  await serve(app, async url => {
    const client = request(url);
    client.on('error', () => {});
    client.end();
    await new Promise<void>(resolve =>
      client.once('response', response => {
        response.once('data', () => {
          client.destroy();
          resolve();
        });
      })
    );
    await cancellation;
    expect(signal.aborted).toBe(true);
    expect(errors).toEqual([]);
  });
});

it('falls back to the socket transport for native requests without Express getters', () => {
  const native = {
    headers: { host: 'example.com', 'x-forwarded-proto': 'https, http' },
    url: '/',
    method: 'GET',
    socket: {},
  };
  expect(nodeToWebRequest(native as unknown as express.Request).url).toBe('http://example.com/');
  expect(
    nodeToWebRequest({ ...native, socket: { encrypted: true } } as unknown as express.Request).url
  ).toBe('https://example.com/');
});

it('settles the disconnected handler without waiting for a late response cancel hook', async () => {
  const app = express();
  let releaseHandler!: (response: Response) => void;
  const responseGate = new Promise<Response>(resolve => {
    releaseHandler = resolve;
  });
  let entered!: () => void;
  const ready = new Promise<void>(resolve => {
    entered = resolve;
  });
  let cancellationStarted!: () => void;
  const cancelling = new Promise<void>(resolve => {
    cancellationStarted = resolve;
  });
  let rejectCancellation!: (reason: Error) => void;
  const cancelGate = new Promise<void>((_resolve, reject) => {
    rejectCancellation = reject;
  });
  const errors: unknown[] = [];
  const bridge = createProductionRequestHandler(
    async () => {
      entered();
      return responseGate;
    },
    error => {
      errors.push(error);
    }
  );
  let settled = false;
  let outgoing!: express.Response;
  app.use((req, res, next) => {
    outgoing = res;
    Promise.resolve(bridge(req, res, next)).then(() => {
      settled = true;
    });
  });
  await serve(app, async url => {
    const client = request(url);
    client.on('error', () => {});
    client.end();
    await ready;
    const closed = new Promise<void>(resolve => outgoing.once('close', resolve));
    client.destroy();
    await closed;
    releaseHandler(
      new Response(
        new ReadableStream({
          cancel() {
            cancellationStarted();
            return cancelGate;
          },
        })
      )
    );
    await cancelling;
    // One event-loop turn drains the handler's microtasks; cancellation remains pending.
    await new Promise<void>(resolve => setImmediate(resolve));
    try {
      expect(settled).toBe(true);
      expect(outgoing.listenerCount('close')).toBe(0);
    } finally {
      rejectCancellation(new Error('late upstream cancellation failure'));
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(errors).toEqual([]);
  });
});

it.each([48, 320, 1200])(
  'preserves FIFO order and request context during a burst of %i SSR starts',
  async size => {
    const { AsyncLocalStorage } = await import('node:async_hooks');
    const { IncomingMessage, ServerResponse } = await import('node:http');
    const { Socket } = await import('node:net');
    const context = new AsyncLocalStorage<number>();
    const starts: Array<[string, number | undefined]> = [];
    const stop = new Error('test end');
    const failures: unknown[] = [];
    const bridge = createProductionRequestHandler(
      async req => {
        starts.push([new URL(req.url).pathname, context.getStore()]);
        throw stop;
      },
      (error, _req, res) => {
        if (error !== stop) failures.push(error);
        res.emit('close');
      },
      { maxQueued: size }
    );
    const peers = Array.from({ length: size }, (_, i) => {
      const req = new IncomingMessage(new Socket()) as express.Request;
      req.method = 'GET';
      req.url = '/' + i;
      const res = new ServerResponse(req) as express.Response;
      res.setHeader('X-Resolved-Mode', 'ssr');
      const done = context.run(i, () => bridge(req, res, () => {}));
      return { res, done };
    });
    const direct = starts.length;
    peers[size - 1].res.emit('close');
    await new Promise<void>(resolve => setImmediate(resolve));
    const first = starts.length;
    await Promise.all(peers.map(x => x.done));
    expect(failures).toEqual([]);
    expect(direct).toBeGreaterThanOrEqual(10);
    expect(first).toBeGreaterThan(direct);
    expect(first).toBeLessThan(size - 1);
    expect(starts).toEqual(Array.from({ length: size - 1 }, (_, i) => ['/' + i, i]));
  }
);

it('charges no render slot to a queued disconnect', async () => {
  const { IncomingMessage, ServerResponse } = await import('node:http');
  const { Socket } = await import('node:net');
  const starts: string[] = [];
  const bridge = createProductionRequestHandler(
    async req => {
      starts.push(new URL(req.url).pathname);
      throw new Error('stop');
    },
    (_error, _req, res) => res.emit('close')
  );
  const jobs = Array.from({ length: 68 }, (_, i) => {
    const req = new IncomingMessage(new Socket()) as express.Request;
    req.method = 'GET';
    req.url = '/' + i;
    const res = new ServerResponse(req) as express.Response;
    res.setHeader('X-Resolved-Mode', 'ssr');
    const done = bridge(req, res, () => {});
    if (i >= 16 && i < 64) res.emit('close');
    return done;
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  const afterFirstTurn = starts.slice();
  await Promise.all(jobs);
  expect(afterFirstTurn.slice(-4)).toEqual(['/64', '/65', '/66', '/67']);
  expect(starts).toHaveLength(20);
});

it('holds the slot through streaming and rejects excess work without caching it', async () => {
  const app = express();
  const started: string[] = [];
  let finish!: () => void;
  app.use(
    createProductionRequestHandler(
      async request => {
        const path = new URL(request.url).pathname;
        started.push(path);
        if (path !== '/stream') return new Response('next');
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('first'));
              finish = () => controller.close();
            },
          })
        );
      },
      error => {
        throw error;
      },
      { maxActive: 1, maxQueued: 0 }
    )
  );
  await serve(app, async url => {
    const stream = await fetch(url + '/stream');
    try {
      const refused = await fetch(url + '/other');
      expect(refused.status).toBe(503);
      expect(refused.headers.get('retry-after')).toBe('1');
      expect(refused.headers.get('cache-control')).toContain('no-store');
      expect(refused.headers.get('x-isr-overload')).toBe('full');
      expect(started).toEqual(['/stream']);
      expect((await renderActive.get()).values[0]?.value).toBe(1);
    } finally {
      finish();
    }
    expect(await stream.text()).toBe('first');
    expect(await (await fetch(url + '/retry')).text()).toBe('next');
  });
});

it('expires a queued cold render without entering the handler', async () => {
  const app = express();
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let notify!: () => void;
  const started = new Promise<void>(resolve => {
    notify = resolve;
  });
  let calls = 0;
  app.use(
    createProductionRequestHandler(
      async () => {
        calls++;
        notify();
        await gate;
        return new Response('ok');
      },
      error => {
        throw error;
      },
      { maxActive: 1, maxQueued: 1, maxWaitMs: 25 }
    )
  );
  await serve(app, async url => {
    const first = fetch(url);
    await started;
    try {
      const refused = await fetch(url + '/different');
      expect(refused.status).toBe(503);
      expect(refused.headers.get('x-isr-overload')).toBe('timeout');
      expect((await renderWaiting.get()).values[0]?.value).toBe(0);
      expect(
        (await renderRejections.get()).values.some(
          row => row.labels.reason === 'timeout' && row.value > 0
        )
      ).toBe(true);
    } finally {
      release();
    }
    await first;
    expect(calls).toBe(1);
  });
});
