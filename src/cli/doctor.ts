import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import pkg from '../../package.json';

// The release pins exact versions. Resolve from the app without executing its dependencies.
export function inspectRuntime(cwd: string, node = process.versions.node) {
  const app = createRequire(resolve(cwd, 'package.json'));
  const expected = { node: pkg.engines.node, ...pkg.peerDependencies };
  return Object.entries(expected).map(([name, required]) => {
    let current: string | undefined;
    if (name === 'node') current = node;
    else {
      try {
        const path = app.resolve(name + '/package.json');
        const version: unknown = JSON.parse(readFileSync(path, 'utf8')).version;
        if (typeof version === 'string') current = version;
      } catch {
        // An absent or unreadable manifest is not a successful check.
      }
    }
    return { name, required, current, ok: current === required };
  });
}
