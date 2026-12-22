// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

//! Release deploy preflight uses only local metadata; no build, upload or network.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { releaseContext, releaseDeployProblems, resolveDeployEnvFile } from '../scripts/bunny-deploy.mjs';

describe('release deploy resolution and preflight', () => {
  let work: string;
  let trioRoot: string;
  let root: string;
  let privateRoot: string;
  let projectsDir: string;
  let credentialFile: string;
  let env: Record<string, string>;

  function json(name: string, value: unknown) {
    writeFileSync(join(trioRoot, name), JSON.stringify(value));
  }
  function context() { return releaseContext({ root, env }); }
  function problems(override: string | null = null) {
    return releaseDeployProblems({ ctx: context(), env, projectsDir: override });
  }

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rv-release-deploy-'));
    trioRoot = join(work, 'release-9.9.9');
    root = join(trioRoot, 'realvirtual-WebViewer~');
    privateRoot = join(trioRoot, 'realvirtual-WebViewer-Private~');
    projectsDir = join(privateRoot, 'projects');
    mkdirSync(root, { recursive: true });
    mkdirSync(projectsDir, { recursive: true });
    credentialFile = join(work, 'deploy.env');
    writeFileSync(credentialFile, '# external credentials stay external\n');
    env = { RV_WEB_DEPLOY_ENV: credentialFile, RV_RELEASE_LOCK_NONCE: 'test-operation-nonce' };
    json('.rv-release.json', {
      schemaVersion: 1, version: '9.9.9', workspaceRoot: work, trioRoot,
      repos: {
        core: { path: root, branch: 'release/9.9.9', cut: 'core-cut' },
        private: { path: privateRoot, branch: 'release/9.9.9', cut: 'private-cut' },
        connect: null,
      },
    });
    json('.rv-release.state.json', { phase: 'deploying' });
    json('.rv-release.lock', { pid: process.pid, operation: 'deploy', nonce: env.RV_RELEASE_LOCK_NONCE, at: '2026-11-12' });
  });
  afterEach(() => { rmSync(work, { recursive: true, force: true }); });

  it('prefers an explicit external file over both local dotenv files', () => {
    writeFileSync(join(root, '.env.production'), '# production\n');
    writeFileSync(join(root, '.env'), '# development\n');
    expect(resolveDeployEnvFile({ root, env })).toEqual({ file: credentialFile, source: 'RV_WEB_DEPLOY_ENV' });
  });

  it('refuses a missing external file even when a local file exists', () => {
    writeFileSync(join(root, '.env.production'), '# local\n');
    rmSync(credentialFile);
    expect(() => resolveDeployEnvFile({ root, env })).toThrow(credentialFile);
    expect(() => resolveDeployEnvFile({ root, env })).toThrow('RV_WEB_DEPLOY_ENV');
  });

  it('falls back from .env.production to .env, then to no credential file', () => {
    expect(resolveDeployEnvFile({ root, env: {} })).toEqual({ file: null, source: null });
    const local = join(root, '.env');
    const production = join(root, '.env.production');
    writeFileSync(local, '# local\n');
    expect(resolveDeployEnvFile({ root, env: {} })).toEqual({ file: local, source: '.env' });
    writeFileSync(production, '# production\n');
    expect(resolveDeployEnvFile({ root, env: {} })).toEqual({ file: production, source: '.env.production' });
  });

  it('allows env-file selection to use an injected existence check', () => {
    expect(resolveDeployEnvFile({ root, env: {}, exists: (file: string) => file === join(root, '.env') }))
      .toEqual({ file: join(root, '.env'), source: '.env' });
  });

  it('uses the trio private repo and projects by default', () => {
    expect(context()).toMatchObject({
      trioRoot, privateRoot, projectsDir, state: { phase: 'deploying' },
      marker: { version: '9.9.9', repos: { connect: null } },
    });
    expect(problems()).toEqual([]);
    expect(problems(projectsDir)).toEqual([]);
    env.BUNNY_PRIVATE_PROJECTS_DIR = projectsDir;
    expect(problems()).toEqual([]);
  });

  it('explicit null disables marker discovery in release preflight', () => {
    expect(releaseContext({ root, env, releaseMarker: null })).toBeNull();
    expect(context()?.privateRoot).toBe(privateRoot);
    json('.rv-release.json', { repos: {} });
    expect(releaseContext({ root, env, releaseMarker: null })).toBeNull();
    expect(() => context()).toThrow('must name an absolute private repo path');
  });

  it.each(['cut', 'delivering', 'merging', 'done'])('refuses phase %s before any deploy', (phase) => {
    json('.rv-release.state.json', { phase });
    expect(problems()).toEqual(['run release-cut begin-deploy first: every delivery must be finished']);
  });

  it('refuses a missing state file', () => {
    rmSync(join(trioRoot, '.rv-release.state.json'));
    expect(problems().join('\n')).toContain('begin-deploy');
  });

  it.each(['', 'another-operation'])('refuses a missing or wrong lock nonce: %s', (nonce) => {
    env.RV_RELEASE_LOCK_NONCE = nonce;
    expect(problems().join('\n')).toContain('run the deploy through release-cut deploy <version> -- ...');
  });

  it('refuses direct invocation without an inherited lock nonce', () => {
    delete env.RV_RELEASE_LOCK_NONCE;
    expect(problems().join('\n')).toContain('run the deploy through release-cut deploy <version> -- ...');
  });

  it('refuses a missing lock even with an inherited nonce', () => {
    rmSync(join(trioRoot, '.rv-release.lock'));
    expect(problems().join('\n')).toContain('release operation lock required');
  });

  it('refuses canonical-checkout overrides from either CLI or environment', () => {
    const canonical = join(work, 'canonical-private', 'projects');
    expect(problems(canonical).join('\n')).toContain('outside the release trio private repo');
    env.BUNNY_PRIVATE_PROJECTS_DIR = canonical;
    expect(problems().join('\n')).toContain('canonical-checkout overrides are refused');
    // A valid CLI path must not hide an inherited override to another checkout.
    expect(problems(projectsDir).join('\n')).toContain('canonical-checkout overrides are refused');
  });

  it('compares project path segments and resolves parent traversals', () => {
    expect(problems(join(`${privateRoot}-other`, 'projects')).join('\n')).toContain('outside');
    expect(problems(join(privateRoot, '..', 'other-private', 'projects')).join('\n')).toContain('outside');
  });

  it('requires external credentials in release mode even when .env or shell credentials exist', () => {
    delete env.RV_WEB_DEPLOY_ENV;
    env.BUNNY_STORAGE_KEY = 'test-only';
    env.BUNNY_STORAGE_ZONE = 'test-zone';
    writeFileSync(join(root, '.env'), '# local\n');
    expect(problems()).toEqual([
      'RV_WEB_DEPLOY_ENV is required for a release deploy unless the core worktree has .env.production',
    ]);
    writeFileSync(join(root, '.env.production'), '# worktree credentials\n');
    expect(problems()).toEqual([]);
  });

  it('returns no release context without a marker, even without the private tree', () => {
    rmSync(join(trioRoot, '.rv-release.json'));
    rmSync(privateRoot, { recursive: true, force: true });
    expect(context()).toBeNull();
    expect(releaseDeployProblems({ ctx: null, env: {} })).toEqual([]);
  });

  it.each(['.rv-release.json', '.rv-release.state.json', '.rv-release.lock'])('names broken JSON metadata: %s', (name) => {
    writeFileSync(join(trioRoot, name), '{broken');
    expect(() => context()).toThrow(join(trioRoot, name));
  });

  it('refuses a marker without an absolute private repo path', () => {
    json('.rv-release.json', { repos: { private: { path: 'relative-private' } } });
    expect(() => context()).toThrow('absolute private repo path');
  });
});
