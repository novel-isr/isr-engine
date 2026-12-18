// One production process for the entire run. Only the local fixture is reachable.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { measureHttp } from './http-load.mjs';

const output = resolve(process.env.SOAK_OUTPUT ?? 'test-results/soak', String(Date.now()));
mkdirSync(output, { recursive: true });
const seconds = Number(process.env.SOAK_SECONDS ?? 30);
const connections = Number(process.env.SOAK_CONNECTIONS ?? 32);
const port = Number(process.env.SOAK_PORT ?? 31489);
if (
  ![seconds, connections, port].every(n => Number.isSafeInteger(n) && n > 0) ||
  port > 65535 ||
  connections > 1000
)
  throw new RangeError('Invalid soak options');
const payload = JSON.stringify({
  messages: Object.fromEntries(
    Array.from({ length: 1000 }, (_, i) => ['label' + i, '译文-' + i + '-translation'])
  ),
  articles: Array.from({ length: 60 }, (_, i) => ({
    title: 'Article-' + i,
    summary: '页面摘要与多语言内容。'.repeat(6),
  })),
});
let calls = 0,
  active = 0,
  peak = 0;
const cms = createServer((_req, res) => {
  calls++;
  peak = Math.max(peak, ++active);
  setTimeout(() => {
    active--;
    res.writeHead(200, { 'content-type': 'application/json' }).end(payload);
  }, 20);
});
cms.listen(0, '127.0.0.1');
await once(cms, 'listening');
const base = 'http://127.0.0.1:' + port;
const child = spawn(
  process.execPath,
  [
    '--import',
    resolve(import.meta.dirname, 'server-diagnostics.mjs'),
    '../../dist/cli/cli.js',
    'start',
  ],
  {
    cwd: join(import.meta.dirname, 'app'),
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      ...process.env,
      REDIS_URL: '',
      PORT: String(port),
      HOST: '127.0.0.1',
      SITE_URL: base,
      NODE_ENV: 'production',
      BENCH_CMS_PORT: String(cms.address().port),
      BENCH_SERVER_DIAGNOSTICS: join(output, 'server.json'),
      BENCH_SAMPLE_LOG: join(output, 'memory.jsonl'),
    },
  }
);
const exited = once(child, 'exit');
const stop = () => {
  child.kill('SIGTERM');
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  let ready = false;
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    const res = await fetch(base + '/report', { signal: AbortSignal.timeout(5000) }).catch(
      () => null
    );
    if (res?.ok && (await res.text()).includes('Article-59') && calls > 0) {
      ready = true;
      break;
    }
    await sleep(100);
  }
  if (!ready) throw new Error('Local report fixture unavailable');
  console.log('Evidence:', output);
  for (let round = 0, remaining = seconds; remaining > 0; round++) {
    const duration = Math.min(30, round % 2 ? remaining : Math.ceil(remaining / 2));
    const flight = round % 2 === 1;
    const path = flight ? '/report_.rsc' : '/report';
    const before = calls;
    peak = 0;
    const r = await measureHttp({
      url: base + path,
      connections,
      duration,
      verifyBody: body =>
        body.includes('Article-59') &&
        body.includes('label999') &&
        (flight ? !body.includes('<main>') : body.includes('<main>')),
    });
    const row = {
      path,
      connections,
      duration,
      cms: calls - before,
      peak,
      qps: Math.round(r.requests.average),
      p95: r.latency.p95,
      p99: r.latency.p99,
      errors: r.errors,
      timeouts: r.timeouts,
      requestErrors: r.diagnostics.request_errors.slice(0, 3),
      non2xx: r.non2xx,
      mismatches: r.mismatches,
    };
    appendFileSync(join(output, 'traffic.jsonl'), JSON.stringify(row) + '\n');
    console.log(JSON.stringify(row));
    if (r.errors || r.non2xx || r.mismatches || !row.qps || row.cms < r.requests.total)
      throw new Error('Invalid workload');
    remaining -= duration;
  }
} finally {
  stop();
  const force = setTimeout(() => child.kill('SIGKILL'), 5000);
  await exited;
  clearTimeout(force);
  cms.close();
  cms.closeAllConnections();
}
const [code, signal] = await exited;
if (code !== 0 && signal !== 'SIGTERM') {
  throw new Error('Render process failed to drain: ' + (signal ?? code));
}
