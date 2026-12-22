// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { it, expect } from 'vitest';
import { extensionsWiringEnabled, writeWorkspaceTsconfig } from '../scripts/_workspace-lib.mjs';

it.each([false, true])('generates actual full typecheck config (enabled=%s)', enabled => {
  const root = mkdtempSync(join(tmpdir(), 'rv-ext-types-'));
  const core = join(root, 'realvirtual-web');
  try {
    mkdirSync(join(core, 'src/ext-stubs'), { recursive: true });
    mkdirSync(join(root, 'extensions'));
    writeFileSync(join(core, 'src/ext-stubs/index.ts'), 'export const plugins = [];');
    writeFileSync(join(root, 'extensions/index.ts'), 'export const plugins = [];');
    writeFileSync(join(root, 'extensions/unreferenced.ts'), 'const broken: string = 42;');
    // `baseUrl: '.'` as in the delivered core tsconfig.json: the generated paths are baseUrl-relative.
    writeFileSync(join(core, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.', paths: {}, noEmit: true } }));
    writeWorkspaceTsconfig(core, enabled);
    const config = JSON.parse(readFileSync(join(core, 'tsconfig.json'), 'utf8'));
    expect(config.compilerOptions.paths['@rv-ext']).toEqual(enabled ? ['../extensions', 'src/ext-stubs'] : ['src/ext-stubs']);
    expect(config.compilerOptions.paths['@rv-ext/*']).toBeDefined();
    const full = JSON.parse(readFileSync(join(core, 'tsconfig.full.json'), 'utf8'));
    expect(full.include.includes('../extensions')).toBe(enabled);
    const check = () => execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '-p', join(core, 'tsconfig.full.json')], { encoding: 'utf8' });
    if (!enabled) { expect(check).not.toThrow(); return; }
    // The type error in the UNREFERENCED extension file breaks the workspace typecheck — and nothing else does.
    let output = '';
    try { check(); } catch (e) { output = String((e as { stdout?: string }).stdout ?? ''); }
    expect(output).toMatch(/extensions[\\/]unreferenced\.ts\(1,7\): error TS2322/);
    expect(output.trim().split(/\r?\n/).filter(Boolean)).toHaveLength(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('every customer workspace is wired; hosted stays register-governed, demo and unscoped builds never', () => {
  const shared = { sharedRepo: true, kind: 'standard' };
  const development = { kind: 'development', project: 'acme' };
  // Workspace channel: standard and development, with or without a register entry.
  expect(extensionsWiringEnabled(shared)).toBe(true);
  expect(extensionsWiringEnabled(development)).toBe(true);
  expect(extensionsWiringEnabled({})).toBe(true);
  expect(extensionsWiringEnabled({ extensions: { enabled: false }, sharedRepo: true })).toBe(true);
  expect(extensionsWiringEnabled({ ...development, extensions: { enabled: false } })).toBe(true);
  // Hosted channel: fail-closed, only an explicit register enable.
  expect(extensionsWiringEnabled(shared, { hosted: true })).toBe(false);
  expect(extensionsWiringEnabled(development, { hosted: true })).toBe(false);
  expect(extensionsWiringEnabled({ ...development, extensions: { enabled: false } }, { hosted: true })).toBe(false);
  expect(extensionsWiringEnabled({ ...development, extensions: { enabled: true } }, { hosted: true })).toBe(true);
  expect(extensionsWiringEnabled({ channel: 'hosted-link' })).toBe(false);
  expect(extensionsWiringEnabled({ channel: 'hosted-link', extensions: { enabled: true } })).toBe(true);
  // Demo / public and unscoped builds: never.
  expect(extensionsWiringEnabled(shared, { publicDemo: true })).toBe(false);
  expect(extensionsWiringEnabled({ extensions: { enabled: true } }, { publicDemo: true })).toBe(false);
  expect(extensionsWiringEnabled(null)).toBe(false);
  expect(extensionsWiringEnabled(undefined)).toBe(false);
});

it.each([false, true])('workspace without extensions folder falls back to the stub; with a local folder the plugin resolves (folder=%s)', withFolder => {
  const root = mkdtempSync(join(tmpdir(), 'rv-ext-shared-'));
  const core = join(root, 'realvirtual-web');
  try {
    mkdirSync(join(core, 'src/ext-stubs'), { recursive: true });
    writeFileSync(join(core, 'src/ext-stubs/index.ts'), 'export const plugins = [];');
    writeFileSync(join(core, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.', paths: {}, noEmit: true } }));
    writeFileSync(join(core, 'vite.config.ts'), 'export default {};');
    if (withFolder) { mkdirSync(join(root, 'extensions')); writeFileSync(join(root, 'extensions/index.ts'), 'export const plugins = [];'); }
    writeWorkspaceTsconfig(core, extensionsWiringEnabled({ kind: 'development', project: 'acme' }));
    // Paths live in tsconfig.json (tsconfig.full.json only extends it and widens `include`).
    const config = JSON.parse(readFileSync(join(core, 'tsconfig.json'), 'utf8'));
    const full = JSON.parse(readFileSync(join(core, 'tsconfig.full.json'), 'utf8'));
    // Wired either way; the stub path is always the second candidate, so a missing folder resolves to the no-op stub.
    expect(config.compilerOptions.paths['@rv-ext']).toEqual(['../extensions', 'src/ext-stubs']);
    expect(full.include).toContain('../extensions');
    const vite = readFileSync(join(core, 'vite.config.ts'), 'utf8');
    expect(vite).toContain("'./src/ext-stubs'");
    expect(vite).toContain("../extensions/");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
