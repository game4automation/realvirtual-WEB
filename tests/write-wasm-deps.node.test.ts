// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeWasmDeps } from '../scripts/write-wasm-deps.mjs';
import { componentsFromWasmSidecar } from '../scripts/lib/rv-wasm-notices.mjs';
import { copyWasmCompanions } from '../scripts/lib/rv-wasm-staging.mjs';

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('node:child_process', () => ({ execFileSync: run }));
let root: string;
let metadata: ReturnType<typeof fixture>;
function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
function fixture() {
  const packages = ['root', 'runtime', 'derive', 'host-only', 'shared', 'build-only'].map(name => ({
    id: name, name, version: '1.0.0', license: 'MIT', source: 'registry+fixture',
    manifest_path: join(root, name, 'Cargo.toml'),
    license_file: name === 'runtime' ? 'sub/LICENSE' : null,
    targets: [{ kind: [name === 'derive' ? 'proc-macro' : 'lib'] }],
  }));
  const edge = (pkg: string, kind: string | null = null) => ({ pkg, dep_kinds: [{ kind }] });
  return { packages, resolve: { root: 'root', nodes: [
    { id: 'root', deps: [edge('runtime'), edge('derive'), edge('build-only', 'build')] },
    { id: 'runtime', deps: [edge('shared')] },
    { id: 'derive', deps: [edge('host-only'), edge('shared')] },
  ] } };
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rv-write-wasm-'));
  metadata = fixture();
  for (const pkg of metadata.packages) write(join(dirname(pkg.manifest_path), 'LICENSE'), `Copyright ${pkg.name}`);
  write(join(root, 'runtime/sub/LICENSE'), 'Copyright nested original');
  for (const file of ['MIT.txt', 'Apache-2.0.txt', 'Unicode-3.0.txt']) {
    write(join(root, 'sysroot/share/doc/rust/licenses', file), `Rust ${file}`);
  }
  write(join(root, 'artifact.wasm'), 'fixture bytes');
  run.mockImplementation((command: string, args: string[]) => {
    if (command === 'cargo') return JSON.stringify(metadata);
    return args[0] === '--version' ? 'rustc 1.90.0 (fixture)' : join(root, 'sysroot');
  });
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); vi.clearAllMocks(); });
function generate() {
  return writeWasmDeps({ manifestPath: join(root, 'root/Cargo.toml'),
    target: 'wasm32-unknown-unknown', wasm: join(root, 'artifact.wasm') });
}

it('preserves same-name original texts through notices and staging', () => {
  const deps = generate();
  const runtime = deps.find((dep: { name: string }) => dep.name === 'runtime')!;
  expect(runtime.licenseFiles).toEqual([
    'artifact.licenses/runtime-1.0.0/LICENSE', 'artifact.licenses/runtime-1.0.0/sub/LICENSE',
  ]);
  const components = componentsFromWasmSidecar(join(root, 'artifact.wasm'));
  expect(components.find((dep: { name: string }) => dep.name === 'runtime')?.licenseText)
    .toContain('Copyright nested original');
  copyWasmCompanions(join(root, 'artifact.wasm'), join(root, 'stage/artifact.wasm'));
  expect(runtime.licenseFiles.map((file: string) => readFileSync(join(root, 'stage', file), 'utf8')))
    .toEqual(['Copyright runtime', 'Copyright nested original']);
});

it('excludes proc macros and host-only dependencies while retaining shared runtime crates', () => {
  expect(generate().map((dep: { name: string }) => dep.name)).toEqual(['runtime', 'rust-std', 'shared']);
  expect(run.mock.calls[0][1]).toContain('--locked');
  expect(run.mock.calls[0][1]).toContain('--offline');
});

it('replaces only the generated license folder when a crate is removed', () => {
  generate();
  write(join(root, 'neighbor.licenses/keep'), 'keep');
  metadata.resolve.nodes[0].deps = [];
  generate();
  expect(existsSync(join(root, 'artifact.licenses/runtime-1.0.0'))).toBe(false);
  expect(existsSync(join(root, 'artifact.licenses/shared-1.0.0'))).toBe(false);
  expect(existsSync(join(root, 'artifact.licenses/rust-std-1.90.0/MIT.txt'))).toBe(true);
  expect(readFileSync(join(root, 'neighbor.licenses/keep'), 'utf8')).toBe('keep');
});
