// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

//! Exercise a copied module in a fresh shell so import.meta.url belongs to the trio.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SOURCE = fileURLToPath(new URL('../scripts/lib/rv-machine-paths.mjs', import.meta.url));
const GET_PATHS = `({ workspace: paths.workspaceRoot(), tmp: paths.tmpDir(),
  rag: paths.ragSeedIndex(), dlls: paths.releaseDllsDir(), worktrees: paths.worktreeRoot() })`;

describe('machine paths in a release trio', () => {
  let work: string;
  let trio: string;
  let core: string;
  let workspace: string;
  let modulePath: string;
  let markerPath: string;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rv-release-paths-'));
    trio = join(work, 'release-9.9.9');
    core = join(trio, 'realvirtual-WebViewer~');
    workspace = join(work, 'workspace');
    modulePath = join(core, 'scripts', 'lib', 'rv-machine-paths.mjs');
    markerPath = join(trio, '.rv-release.json');
    mkdirSync(dirname(modulePath), { recursive: true });
    mkdirSync(workspace);
    copyFileSync(SOURCE, modulePath);
    writeMarker(workspace);
  });
  afterEach(() => { rmSync(work, { recursive: true, force: true }); });

  function writeMarker(root: unknown) {
    writeFileSync(markerPath, JSON.stringify({ schemaVersion: 1, version: '9.9.9', workspaceRoot: root }));
  }

  //! Each call clears inherited RV_* overrides and imports the fixture copy in a new Node process.
  function fresh(expression = GET_PATHS, overrides: NodeJS.ProcessEnv = {}) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^RV_/i.test(key)));
    const script = `try {
      const paths = await import(${JSON.stringify(pathToFileURL(modulePath).href)});
      console.log(JSON.stringify(${expression}));
    } catch (error) { console.log(JSON.stringify({ error: error.message })); }`;
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: core, env: { ...env, ...overrides }, encoding: 'utf8',
    }));
  }

  it('derives every machine path from the marker in a fresh shell', () => {
    expect(fresh()).toEqual({
      workspace,
      tmp: join(workspace, 'rv-tmp'),
      rag: join(workspace, 'rag-runtime', 'data-scaleway', 'runtime', 'vector-index.json'),
      dlls: join(workspace, 'game4automation', 'realvirtualReleaseDLLs'),
      worktrees: join(dirname(workspace), 'rv-worktrees'),
    });
  });

  it('returns the marker path and its plain JSON contents', () => {
    expect(fresh('paths.findReleaseMarker()')).toEqual({
      path: markerPath, marker: { schemaVersion: 1, version: '9.9.9', workspaceRoot: workspace },
    });
    const nearer = join(core, '.rv-release.json');
    writeFileSync(nearer, '{"schemaVersion":1,"version":"nearest"}');
    expect(fresh('paths.findReleaseMarker()').path).toBe(nearer);
  });

  it('keeps RV_WORKSPACE_ROOT ahead of Plastic and a broken release marker', () => {
    mkdirSync(join(core, '.plastic'));
    writeFileSync(markerPath, '{broken');
    expect(fresh('paths.workspaceRoot()', { RV_WORKSPACE_ROOT: workspace })).toBe(workspace);
  });

  it('keeps the Plastic walk-up ahead of the release marker', () => {
    mkdirSync(join(core, '.plastic'));
    writeFileSync(markerPath, '{broken');
    expect(fresh('paths.workspaceRoot()')).toBe(core);
  });

  it('keeps the structural fallback when there is no marker', () => {
    rmSync(markerPath);
    expect(fresh('paths.findReleaseMarker()')).toBeNull();
    expect(fresh('paths.workspaceRoot()')).toBe(resolve(dirname(modulePath), '../../../../../..'));
  });

  it('names a malformed marker instead of silently using the fallback', () => {
    writeFileSync(markerPath, '{broken');
    expect(fresh().error).toContain(markerPath);
    expect(fresh('paths.findReleaseMarker()').error).toContain(markerPath);
  });

  it.each(['relative-workspace', null, 42])('refuses a non-absolute workspaceRoot: %s', (root) => {
    writeMarker(root);
    expect(fresh().error).toContain(markerPath);
    expect(fresh().error).toContain('existing absolute workspaceRoot');
  });

  it('refuses a workspaceRoot that no longer exists', () => {
    writeMarker(join(work, 'missing-workspace'));
    expect(fresh().error).toContain(markerPath);
  });

  it('preserves the individual machine-path overrides', () => {
    const overrides = {
      RV_DELIVER_TMP: join(work, 'custom-tmp'),
      RV_WORKTREE_ROOT: join(work, 'custom-worktrees'),
      RV_RAG_SEED_INDEX: join(work, 'custom-index.json'),
      RV_RELEASE_DLLS: join(work, 'custom-dlls'),
    };
    expect(fresh(GET_PATHS, overrides)).toEqual({
      workspace, tmp: overrides.RV_DELIVER_TMP, worktrees: overrides.RV_WORKTREE_ROOT,
      rag: overrides.RV_RAG_SEED_INDEX, dlls: overrides.RV_RELEASE_DLLS,
    });
  });
});
