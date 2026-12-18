import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { inspectRuntime } from '../doctor';
import pkg from '../../../package.json';

it('checks exact peers from the consumer directory and reports unreadable packages', () => {
  const root = mkdtempSync(join(tmpdir(), 'isr-doctor-'));
  try {
    for (const [name, version] of Object.entries(pkg.peerDependencies)) {
      const folder = join(root, 'node_modules', name);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'package.json'), JSON.stringify({ name, version }));
    }
    expect(inspectRuntime(root, pkg.engines.node).every(row => row.ok)).toBe(true);
    writeFileSync(join(root, 'node_modules/vite/package.json'), '{"version":"0.0.1"}');
    writeFileSync(join(root, 'node_modules/react/package.json'), '{}');
    expect(
      inspectRuntime(root, '0.0.1')
        .filter(row => !row.ok)
        .map(row => row.name)
        .sort()
    ).toEqual(['node', 'react', 'vite']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
