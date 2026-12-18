import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect } from 'vitest';
import { alignDependencies } from '../align';
import pkg from '../../../package.json';

it('previews the complete peer set and preserves dependency placement on repeat upgrades', ({
  onTestFinished,
}) => {
  const cwd = mkdtempSync(join(tmpdir(), 'align-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, 'package.json');
  const input =
    '{"name":"consumer","dependencies":{"vite":"^7.0.0","other":"workspace:*"},"scripts":{"test":"test"}}';
  writeFileSync(file, input);
  expect(alignDependencies(cwd)).toHaveLength(4);
  expect(readFileSync(file, 'utf8')).toBe(input);
  expect(alignDependencies(cwd, true)).toHaveLength(4);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
    name: 'consumer',
    dependencies: { 'isr-engine': pkg.version, ...pkg.peerDependencies, other: 'workspace:*' },
    scripts: { test: 'test' },
  });
  expect(alignDependencies(cwd, true)).toEqual([]);
  for (const bad of [
    { dependencies: { vite: 'catalog:' } },
    { devDependencies: { react: 'workspace:*' } },
    { dependencies: { react: '1.0.0' }, devDependencies: { react: '2.0.0' } },
  ]) {
    writeFileSync(file, JSON.stringify(bad));
    expect(() => alignDependencies(cwd, true)).toThrow();
    expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(bad));
  }
});
