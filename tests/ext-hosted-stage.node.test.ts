// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { runBuild } from '../scripts/_workspace-lib.mjs';
import { stageExtensions } from '../scripts/lib/rv-extension-delivery.mjs';
import { assertNoPublishableSource, stageAndBuild } from '../scripts/bunny-deploy.mjs';

it.each(['key.pem.bak', 'key.key.orig', 'id_rsa.old', '.rv-0123456789abcdef0123456789abcdef.bak'])(
  'refuses tracked secret copies in extension source: %s', name => {
    const root = mkdtempSync(join(tmpdir(), 'rv-ext-secret-'));
    const source = join(root, 'extensions/example-co'), destination = join(root, 'output');
    const customer = { customer: 'example-co', extensions: { enabled: true, source: 'extensions/example-co' } };
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    try {
      mkdirSync(source, { recursive: true });
      git('init');
      writeFileSync(join(source, 'index.ts'), 'export const plugins = [];');
      writeFileSync(join(source, name), 'opaque bytes');
      git('add', '.');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture');
      expect(() => stageExtensions(root, destination, customer)).toThrow(/Forbidden extension source file/);
      expect(existsSync(join(destination, name))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  },
);

it('stages only clean tracked files, excludes ignored secrets, refuses dirty and foreign sources', () => {
  const root = mkdtempSync(join(tmpdir(), 'rv-ext-hosted-'));
  const source = join(root, 'extensions/example-co'), destination = join(root, 'output');
  const customer = { customer: 'example-co', extensions: { enabled: true, source: 'extensions/example-co' } };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  try {
    mkdirSync(source, { recursive: true });
    git('init');
    writeFileSync(join(root, '.gitignore'), '**/ignored.secret');
    writeFileSync(join(source, 'index.ts'), 'export const plugins = [];');
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture');
    writeFileSync(join(source, 'ignored.secret'), 'never copy');
    stageExtensions(root, destination, customer);
    expect(existsSync(join(destination, 'index.ts'))).toBe(true);
    expect(existsSync(join(destination, 'ignored.secret'))).toBe(false);
    expect(stageExtensions(root, destination, { customer: 'another-co' })).toBeNull();
    expect(() => stageExtensions(root, destination, { ...customer, customer: 'another-co' })).toThrow();
    writeFileSync(join(source, 'index.ts'), 'dirty');
    expect(() => stageExtensions(root, destination, customer)).toThrow(/clean/);
    git('checkout', '--', 'extensions/example-co/index.ts');
    rmSync(source, { recursive: true });
    symlinkSync(destination, source, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => stageExtensions(root, join(root, 'other'), customer)).toThrow(/links/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
it.each(['private.ts', 'private.tsx', 'chunk.js.map', 'inline.js', 'external.js'])('refuses source artifact %s', name => {
  const root = mkdtempSync(join(tmpdir(), 'rv-ext-refusal-'));
  try {
    writeFileSync(join(root, name), name === 'inline.js' ? '//# sourceMappingURL=data:application/json;base64,e30=' : name === 'external.js' ? '//# sourceMappingURL=chunk.js.map' : 'source');
    expect(() => assertNoPublishableSource(root)).toThrow(/Refusing/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
it.each([
  ['trailing.js', 'console.log(1);\n//# sourceMappingURL=trailing.js.map\n'],
  ['styles.css', 'a{}\n/*# sourceMappingURL=styles.css.map */\n'],
])('refuses a sourcemap annotation on a later line (%s)', (name, content) => {
  const root = mkdtempSync(join(tmpdir(), 'rv-ext-refusal-'));
  try {
    writeFileSync(join(root, name), content);
    expect(() => assertNoPublishableSource(root)).toThrow(/Refusing/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
it('accepts a bundle that only mentions sourceMappingURL in code (Monaco TypeScript worker)', () => {
  const root = mkdtempSync(join(tmpdir(), 'rv-ext-tsworker-'));
  try {
    mkdirSync(join(root, 'assets'));
    writeFileSync(join(root, 'assets/ts.worker-abc.js'), 'class A{}R.writeComment(`//# sourceMappingURL=${ce}`);const x="sourceMappingURL=";\n');
    expect(() => assertNoPublishableSource(root)).not.toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
it('demo ignores inherited extension approval when staging/building', () => {
  const root = mkdtempSync(join(tmpdir(), 'rv-ext-demo-'));
  let options: any;
  try {
    stageAndBuild({ mode: 'demo', dryRun: true }, {
      stage: (value: any) => { options = value; return { workspaceRoot: root }; },
      assertTierLeak: () => {},
      build: (_root: string, value: any) => { expect(value.extensionsEnabled).toBe(false); return {}; },
    });
    expect(options.hostedExtensions).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('passes register approval independently for successive hosted owners', () => {
  for (const enabled of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), 'rv-ext-owner-'));
    const owner = { customer: enabled ? 'example-co' : 'another-co', kind: 'development', extensions: { enabled, source: enabled ? 'extensions/example-co' : undefined }, delivery: { channel: 'hosted-link', tier: 'commercial', projects: ['fixture-project'], restrictedFeatures: [] } };
    try {
      stageAndBuild({ mode: 'private', projectDir: join(root, 'projects/fixture-project'), dryRun: true }, {
        resolveOwner: () => owner,
        stage: (value: any) => {
          expect(value.delivery.extensions).toEqual(owner.extensions);
          expect(value.hostedExtensions).toBe(true);
          expect(value.workspaceFiles).toBe(false);
          return { workspaceRoot: root };
        },
        build: (_root: string, value: any) => { expect(value.extensionsEnabled).toBe(enabled); return {}; },
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

it.each(['public', 'demo', 'private'])('managed %s build removes ambient overrides and source maps', mode => {
  const root = mkdtempSync(join(tmpdir(), 'rv-ext-env-'));
  const oldExtensions = process.env.RV_EXTENSIONS_DIR, oldMaps = process.env.RV_SOURCEMAP;
  process.env.RV_EXTENSIONS_DIR = join(root, 'foreign');
  process.env.RV_SOURCEMAP = '1';
  try {
    const core = join(root, 'realvirtual-web');
    mkdirSync(join(core, 'dist'), { recursive: true });
    writeFileSync(join(core, 'package.json'), '{}');
    for (const enabled of [true, false]) {
      runBuild(root, { mode, extensionsEnabled: enabled, npmRunner: (_args: string[], options: any) => {
        expect(options.env.RV_SOURCEMAP).toBeUndefined();
        expect(options.env.RV_EXTENSIONS_DIR).toBe(mode === 'private' && enabled ? join(root, 'extensions') : join(core, 'src/ext-stubs'));
      } });
    }
  } finally {
    if (oldExtensions === undefined) delete process.env.RV_EXTENSIONS_DIR; else process.env.RV_EXTENSIONS_DIR = oldExtensions;
    if (oldMaps === undefined) delete process.env.RV_SOURCEMAP; else process.env.RV_SOURCEMAP = oldMaps;
    rmSync(root, { recursive: true, force: true });
  }
});
