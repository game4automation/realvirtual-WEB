// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trimProjectLibraries } from '../scripts/lib/rv-library-trim.mjs';
import { BUILD_TRUSTED_CODE_FILE, collectTrustedLibraryCode, writeBuildTrustedCode } from '../scripts/lib/rv-trusted-library-code.mjs';
import { nativeConsentKey } from '../src/core/engine/rv-native-consent-key';
import { glbWithNodeExtras } from './fixtures/library-trim/library-trim-fixture';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const CODE = 'function generate(v) { return { instances: [], nodes: [], messages: [] }; } // staged';
const ID = 'prj_realvirtual_hosted_library';
function fixture(failure = '', runtime: 'Sandbox' | 'Three' = 'Sandbox') {
  const root = mkdtempSync(join(tmpdir(), 'rv-staged-code-')); roots.push(root);
  const library = join(root, 'library'), consumer = join(root, 'consumer'), core = join(root, 'core');
  mkdirSync(library); mkdirSync(consumer);
  writeFileSync(join(library, 'project.json'), JSON.stringify({ schemaVersion: 2, id: ID, kind: 'library',
    documents: [{ id: 'axis', path: 'axis.glb' }] }));
  writeFileSync(join(library, 'axis.glb'), glbWithNodeExtras([{ NodeId: 'axis-family', ParametricComponent: {
    Runtime: runtime, Code: CODE, CodeHash: 'authored-hash-is-not-evidence', sourceOrigin: 'https://library.realvirtual.io',
  }, WebComponent: { Code: CODE } }]));
  writeFileSync(join(consumer, 'project.json'), JSON.stringify({ schemaVersion: 2, id: 'consumer', kind: 'demo',
    libraries: [{ projectId: ID }], documents: [{ id: 'layout', path: 'layout.glb' }] }));
  writeFileSync(join(consumer, 'layout.glb'), glbWithNodeExtras([{ AssetReference: {
    assetId: 'axis', providerId: 'library-projects', sourceId: ID,
  } }]));
  const calls: string[][] = [];
  const git = (args: string[]) => {
    calls.push(args);
    const stdout = args[0] === 'config' ? failure === 'remote' ? 'https://unrelated.invalid/repo.git'
      : 'https://git.realvirtual.io/rv-internal/realvirtual-library.git'
      : args[0] === 'symbolic-ref' ? failure === 'branch' ? 'spike' : 'main'
      : args[0] === 'status' ? failure === 'dirty' ? ' M axis.glb' : ''
      : args[0] === 'ls-files' ? failure === 'untracked' ? 'project.json\0' : 'project.json\0axis.glb\0'
      : args.at(-1) === 'HEAD' || failure !== 'head' ? 'a'.repeat(40) : 'b'.repeat(40);
    return { status: 0, stdout };
  };
  const keys = new Set<string>();
  const stage = () => trimProjectLibraries(consumer, { libraries: { [ID]: library } }, { trustedCodeKeys: keys, trustedCodeGit: git });
  return { root, library, consumer, core, calls, keys, stage };
}

describe('hosted-library evidence in offline build staging', () => {
  it.each(['Sandbox', 'Three'] as const)('the actual trim emits the runtime-compatible %s key only', async runtime => {
    const f = fixture('', runtime); f.stage();
    const key = await nativeConsentKey(runtime, CODE);
    expect([...f.keys]).toEqual([key]);
    expect(readFileSync(join(f.consumer, `libraries/${ID}/axis.glb`))).toEqual(readFileSync(join(f.library, 'axis.glb')));
    writeBuildTrustedCode(f.core, f.keys);
    const source = readFileSync(join(f.core, BUILD_TRUSTED_CODE_FILE), 'utf8');
    expect(source).toContain(key); expect(source).not.toContain(CODE);
    expect(existsSync(join(f.consumer, BUILD_TRUSTED_CODE_FILE))).toBe(false);
    expect(readFileSync(join(f.consumer, 'project.json'), 'utf8')).not.toContain(key);
    expect(f.calls.some(args => args[0] === 'fetch')).toBe(false);
    // Reusing a source checkout never inherits an earlier build's evidence.
    writeBuildTrustedCode(f.core, []);
    expect(readFileSync(join(f.core, BUILD_TRUSTED_CODE_FILE), 'utf8')).not.toContain(key);
  });

  it.each(['branch', 'dirty', 'head', 'remote', 'untracked'])('refuses %s proof before copying or publishing any keys', failure => {
    const f = fixture(failure);
    const before = readFileSync(join(f.consumer, 'project.json'), 'utf8');
    expect(f.stage).toThrow(); expect(f.keys.size).toBe(0);
    expect(existsSync(join(f.consumer, 'libraries'))).toBe(false);
    expect(readFileSync(join(f.consumer, 'project.json'), 'utf8')).toBe(before);
  });

});


// These tests run remotely. Git writes are confined to newly created fixture
// repositories; no fetch, push, source-repo mutation or injected proof is used.
describe('the real --library folder is the offline trust anchor', () => {
  function committed(runtime: 'Sandbox' | 'Three') {
    const f = fixture('', runtime);
    const git = (...args: string[]) => {
      const result = spawnSync('git', ['-C', f.library, '-c', 'core.hooksPath=' + join(f.root, 'no-hooks'),
        '-c', 'commit.gpgsign=false', '-c', 'user.name=Trust fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { encoding: 'utf8', windowsHide: true });
      if (result.status !== 0) throw new Error(result.stderr || String(result.error));
      return result.stdout.trim();
    };
    git('init', '--initial-branch=main');
    git('config', 'remote.origin.url', 'https://git.realvirtual.io/rv-internal/realvirtual-library.git');
    git('add', '--', 'project.json', 'axis.glb'); git('commit', '-m', 'Fixture');
    git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));
    const manifest = JSON.parse(readFileSync(join(f.library, 'project.json'), 'utf8'));
    const library = { projectId: ID, neededBy: [], manifest, documentIds: [], files: ['axis.glb'],
      source: { folder: f.library, manifest, readDocument: () => null } };
    const collect = () => collectTrustedLibraryCode(library, f.keys);
    return { ...f, git, collect };
  }
  it.each(['Sandbox', 'Three'] as const)('%s evidence comes from the exact clean folder supplied to staging', async runtime => {
    const f = committed(runtime); f.collect();
    expect([...f.keys]).toEqual([await nativeConsentKey(runtime, CODE)]);
  });
  it.each(['Sandbox', 'Three'] as const)('a foreign remote cannot mint %s digests', runtime => {
    const f = committed(runtime); f.git('config', 'remote.origin.url', 'https://foreign.invalid/library.git');
    expect(f.collect).toThrow(/approved library repository/); expect(f.keys.size).toBe(0);
  });
  it.each(['Sandbox', 'Three'] as const)('uncommitted %s generator bytes cannot mint digests', runtime => {
    const f = committed(runtime);
    writeFileSync(join(f.library, 'axis.glb'), glbWithNodeExtras([{ ParametricComponent: { Runtime: runtime, Code: CODE + ' ' } }]));
    expect(f.collect).toThrow(/clean main/); expect(f.keys.size).toBe(0);
  });
});
