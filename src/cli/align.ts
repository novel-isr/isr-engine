import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pkg from '../../package.json';

type Manifest = {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

// Use the version of the CLI being invoked. No registry lookup or lifecycle
// scripts are necessary to plan an upgrade, including in offline environments.
export function alignDependencies(cwd: string, write = false) {
  const path = resolve(cwd, 'package.json');
  const raw = readFileSync(path, 'utf8');
  const manifest: Manifest = JSON.parse(raw);
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    manifest.name === pkg.name
  ) {
    throw new Error('请在应用的 package.json 所在目录执行');
  }
  const changes: string[] = [];
  const sections = [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ] as const;
  for (const section of sections) {
    const deps = manifest[section];
    if (deps !== undefined && (!deps || typeof deps !== 'object' || Array.isArray(deps)))
      throw new Error('无效的 ' + section);
  }
  for (const [name, version] of Object.entries({
    [pkg.name]: pkg.version,
    ...pkg.peerDependencies,
  })) {
    const owners = sections.filter(section => Object.hasOwn(manifest[section] ?? {}, name));
    const section = owners[0] ?? (name === 'vite' ? 'devDependencies' : 'dependencies');
    const current = manifest[section]?.[name];
    if (
      owners.length > 1 ||
      section === 'peerDependencies' ||
      section === 'optionalDependencies' ||
      (current !== undefined &&
        (typeof current !== 'string' || !/^[~^]?\d+\.\d+\.\d+([+-][a-zA-Z0-9.-]+)?$/.test(current)))
    ) {
      throw new Error(name + ' 使用特殊版本或重复声明，请先手动核对，未写入任何更改');
    }
    if (current === version) continue;
    (manifest[section] ??= {})[name] = version;
    changes.push(section + '.' + name + '  ' + (current ?? '未声明') + ' → ' + version);
  }
  if (write && changes.length) {
    const indent = raw.match(/\n([ \t]+)"/)?.[1] ?? '  ';
    const newline = raw.includes('\r\n') ? '\r\n' : '\n';
    const json = JSON.stringify(manifest, null, indent).replaceAll('\n', newline);
    writeFileSync(path, json + (raw.endsWith('\n') ? newline : ''));
  }
  return changes;
}
