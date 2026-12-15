import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

it('persists GC distributions by phase and live memory in the benchmark artifact', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'isr-diagnostics-'));
  const output = join(folder, 'sample.json');
  try {
    await promisify(execFile)(
      process.execPath,
      [
        '--expose-gc',
        '--import',
        new URL('../server-diagnostics.mjs', import.meta.url).href,
        '-e',
        'global.gc(); setTimeout(() => {}, 1100)',
      ],
      { env: { ...process.env, BENCH_SERVER_DIAGNOSTICS: output } }
    );
    const report = JSON.parse(await readFile(output, 'utf8'));
    expect(report.gc.major.count).toBeGreaterThan(0);
    expect(report.gc.major.p99_ms).toBeGreaterThan(0);
    expect(report.gc.major.total_ms).toBeGreaterThan(0);
    expect(report.gc.minor.count).toBeGreaterThanOrEqual(0);
    expect(report.samples[0].memory.rss).toBeGreaterThan(0);
    expect(report.samples[0].memory.heapUsed).toBeGreaterThan(0);
    expect(report.samples[0].stalled).toEqual([]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
