#!/usr/bin/env node
// Packs the built plugin into `core-hub-dsh-plugin-<version>.tgz` (scripts.pack:harness): the
// tarball a harness installs, and the one npm receives (docs/RELEASING.md). Its package.json keeps
// what installing the plugin needs and drops what only this repository uses: development
// dependencies and scripts. Packed by pnpm, `workspace:*` would turn into
// `@corehub/contracts@<version>`, a name in a scope that is not ours on npm.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(here, '../..');
const pkg = JSON.parse(readFileSync(path.join(here, 'package.json'), 'utf8'));

if (!existsSync(path.join(here, 'dist', 'index.js'))) {
  console.error('dsh-plugin pack: dist/ is missing; run the build first.');
  process.exit(1);
}

const manifest = { ...pkg };
delete manifest.devDependencies;
delete manifest.scripts;
for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
  for (const [name, range] of Object.entries(manifest[field] ?? {})) {
    if (String(range).startsWith('workspace:')) {
      console.error(`dsh-plugin pack: ${field}.${name} is ${range}; the tarball must stand alone.`);
      process.exit(1);
    }
  }
}

const stage = mkdtempSync(path.join(tmpdir(), 'dsh-plugin-pack-'));
try {
  for (const entry of pkg.files)
    cpSync(path.join(here, entry), path.join(stage, entry), { recursive: true });
  cpSync(path.join(root, 'LICENSE'), path.join(stage, 'LICENSE'));
  writeFileSync(path.join(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const out = execFileSync('npm', ['pack', '--json', '--pack-destination', here], {
    cwd: stage,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  const [packed] = JSON.parse(out);
  console.log(
    `dsh-plugin pack: ${packed.filename} (${packed.entryCount} files, ${packed.size} bytes)`,
  );
  console.log(`  shasum ${packed.shasum}`);
  console.log(`  integrity ${packed.integrity}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
