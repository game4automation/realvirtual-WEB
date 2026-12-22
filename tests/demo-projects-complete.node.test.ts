// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

//! Completeness guard of a `--demo` deploy (2026-11-16): the 6.8.0 demo was deployed from a
//! release-trio Private branch cut before UR10e-Workcell got its `distribution.demo` flag, and the
//! project was silently missing. Every demo:true project of the Private reference ref must ship,
//! or the deploy aborts naming the project and the reason. Real git, no doubles for the proof.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  assertDemoProjectsComplete, planDemoProjects, type DemoProjectsGit,
} from '../scripts/_demo-projects.mjs';
import * as bunnyDeploy from '../scripts/bunny-deploy.mjs';
import { glbWithNodeExtras } from './fixtures/library-trim/library-trim-fixture';

const MODEL = 'models/cell.glb';
//! `deployPublic` is not part of bunny-deploy.d.mts; this test only needs its rejection.
const { deployPublic } = bunnyDeploy as unknown as {
  deployPublic(cfg: unknown, opts: unknown, deps: Record<string, unknown>): Promise<void>;
};
const realGit: DemoProjectsGit = (args, cwd) => {
  const result = spawnSync('git', ['-C', cwd, '-c', 'core.quotepath=off', ...args], { encoding: 'utf8' });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout };
};

describe('assertDemoProjectsComplete', () => {
  let work: string;
  let privateRoot: string;

  function put(rel: string, bytes: string | Uint8Array) {
    mkdirSync(dirname(join(privateRoot, rel)), { recursive: true });
    writeFileSync(join(privateRoot, rel), bytes);
  }
  function git(...args: string[]): string {
    const result = spawnSync('git', ['-C', privateRoot, '-c', 'user.name=Sample Author', '-c', 'user.email=sample@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  }
  function project(folder: string, code: string, demo: boolean) {
    put(`projects/${folder}/project.json`, JSON.stringify({
      schemaVersion: 2, id: `prj_${code.replace(/-/g, '_')}`, code, name: folder,
      distribution: { demo }, libraries: [],
      documents: [{ id: `doc_${code.replace(/-/g, '_')}`, name: folder, path: MODEL }],
      settings: { start: { document: `doc_${code.replace(/-/g, '_')}`, mode: 'hmi' } },
    }, null, 2));
    put(`projects/${folder}/${MODEL}`, glbWithNodeExtras([{}]));
  }
  function commit(message: string): string {
    git('add', '--', '.');
    git('commit', '--quiet', '-m', message);
    return git('rev-parse', 'HEAD');
  }
  //! The release shape of 2026-11-16: the branch was cut, THEN main published another demo project.
  function releaseCutBeforeFlag() {
    git('init', '--quiet');
    project('LaserWelding', 'laser-welding', true);
    project('Workcell', 'workcell', false);
    const cut = commit('release cut');
    project('Workcell', 'workcell', true);
    project('Packing', 'packing', true);
    const main = commit('publish Workcell and Packing as demos');
    git('update-ref', 'refs/remotes/origin/main', main);
    git('checkout', '--quiet', cut);
    rmSync(join(privateRoot, 'projects/Packing'), { recursive: true, force: true });
    return { cut, main };
  }
  const check = (env: Record<string, string | undefined> = {}) =>
    assertDemoProjectsComplete(planDemoProjects(privateRoot, { git: realGit }), privateRoot, { git: realGit, env });

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rv-demo-complete-'));
    privateRoot = join(work, 'private');
    mkdirSync(privateRoot);
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  it('aborts on a release checkout that predates a demo flag and names project and reason', () => {
    releaseCutBeforeFlag();
    expect(planDemoProjects(privateRoot, { git: realGit }).projects.map((p) => p.code)).toEqual(['laser-welding']);
    let message = '';
    try { check(); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/2 demo:true project\(s\) would be missing/);
    expect(message).toMatch(/Workcell \(code workcell\): flagged distribution\.demo: true on origin\/main, but .*has the folder but not the flag - the checkout predates it/);
    expect(message).toMatch(/Packing \(code packing\): .*the folder is absent in the Private checkout .*wrong Private path/);
    expect(message).toContain(privateRoot);
    expect(message).not.toMatch(/LaserWelding/);
  });

  it('blocks main-only trio demos with the release version and actual history SHA', () => {
    const { cut, main } = releaseCutBeforeFlag();
    git('update-ref', 'refs/heads/release/9.9.9', cut);
    const plan = planDemoProjects(privateRoot, { git: realGit });
    const options = { git: realGit, env: {}, referenceRef: 'release/9.9.9', releaseVersion: '9.9.9' };
    let message = '';
    try { assertDemoProjectsComplete(plan, privateRoot, options); } catch (error) { message = (error as Error).message; }
    expect(message).toContain('Packing (code packing)');
    expect(message).toContain('Workcell (code workcell)');
    expect(message).toContain(`release-cut.mjs pick 9.9.9 --repo private --sha ${main}`);
    expect(message).toContain('RV_DEMO_PROJECTS_ALLOW_MISSING=Packing');
    const allowed = assertDemoProjectsComplete(plan, privateRoot, {
      ...options, env: { RV_DEMO_PROJECTS_ALLOW_MISSING: 'Packing,workcell' },
    });
    expect(allowed).toMatchObject({ notices: [
      { folder: 'Packing', code: 'packing' }, { folder: 'Workcell', code: 'workcell' },
    ] });
  });

  it('returns a warning without blocking when trio origin/main cannot be read', () => {
    const { cut } = releaseCutBeforeFlag();
    git('update-ref', 'refs/heads/release/9.9.9', cut);
    git('update-ref', '-d', 'refs/remotes/origin/main');
    const options = { git: realGit, env: {}, referenceRef: 'release/9.9.9', releaseVersion: '9.9.9' };
    expect(assertDemoProjectsComplete(planDemoProjects(privateRoot, { git: realGit }), privateRoot, options))
      .toMatchObject({ notices: [{ warning: expect.stringMatching(/origin\/main.*cannot enumerate/) }] });
  });

  it('passes when the checkout carries every flagged project of the reference ref', () => {
    const { main } = releaseCutBeforeFlag();
    git('checkout', '--quiet', main);
    expect(check()).toEqual({ ref: 'origin/main', allowedMissing: [] });
  });

  it('a deliberate omission must be named by code or folder', () => {
    releaseCutBeforeFlag();
    expect(() => check({ RV_DEMO_PROJECTS_ALLOW_MISSING: 'workcell' })).toThrow(/Packing \(code packing\)/);
    expect(check({ RV_DEMO_PROJECTS_ALLOW_MISSING: 'workcell, Packing' }).allowedMissing.sort()).toEqual(['Packing', 'Workcell']);
  });

  it('a missing reference ref aborts; RV_DEMO_PROJECTS_REF selects another ref or none', () => {
    const { cut } = releaseCutBeforeFlag();
    git('update-ref', '-d', 'refs/remotes/origin/main');
    expect(() => check()).toThrow(/reference ref "origin\/main" does not exist/);
    expect(check({ RV_DEMO_PROJECTS_REF: cut }).ref).toBe(cut);
    expect(check({ RV_DEMO_PROJECTS_REF: 'none' }).ref).toBe('none');
  });

  it('a wrong Private path aborts instead of shipping no demo project', () => {
    expect(() => assertDemoProjectsComplete({ projects: [], privateRoot: '' }, join(work, 'absent'), { git: realGit, env: {} }))
      .toThrow(/no Private projects folder .*wrong Private path/);
    expect(() => assertDemoProjectsComplete({ projects: [], privateRoot: '' }, undefined, { git: realGit, env: {} }))
      .toThrow(/wrong Private path/);
  });

  it.each(['enumeration', 'blob read', 'JSON parse'])('aborts on reference %s failure', (failure) => {
    const { main } = releaseCutBeforeFlag();
    git('checkout', '--quiet', main);
    const plan = planDemoProjects(privateRoot, { git: realGit });
    const referenceGit: DemoProjectsGit = (args, cwd) => {
      if (failure === 'enumeration' && args[0] === 'ls-tree') return { status: 1, stdout: '' };
      if (args[0] === 'show' && args[1].includes('/Packing/')) {
        if (failure === 'blob read') return { status: 1, stdout: '' };
        if (failure === 'JSON parse') return { status: 0, stdout: '{ broken' };
      }
      return realGit(args, cwd);
    };
    expect(() => assertDemoProjectsComplete(plan, privateRoot, { git: referenceGit, env: {} }))
      .toThrow(failure === 'enumeration'
        ? /origin\/main.*cannot enumerate projects/
        : failure === 'blob read'
          ? /origin\/main.*cannot read projects\/Packing\/project.json/
          : /origin\/main.*invalid JSON in projects\/Packing\/project.json/);
    expect(assertDemoProjectsComplete(plan, privateRoot, { git: referenceGit, env: { RV_DEMO_PROJECTS_REF: 'none' } }).ref)
      .toBe('none');
  });

  it('ignores metadata.demo in a valid manifest without distribution.demo', () => {
    mkdirSync(join(privateRoot, 'projects'), { recursive: true });
    put('projects/Metadata/project.json', JSON.stringify({
      code: 'metadata-demo', distribution: { demo: false }, metadata: { demo: true },
    }));
    expect(assertDemoProjectsComplete({ projects: [], privateRoot }, privateRoot, {
      git: realGit, env: { RV_DEMO_PROJECTS_REF: 'none' },
    })).toEqual({ ref: 'none', allowedMissing: [] });
  });

  it('a flagged but unreadable manifest in the checkout is not skipped silently', () => {
    git('init', '--quiet');
    project('LaserWelding', 'laser-welding', true);
    git('update-ref', 'refs/remotes/origin/main', commit('base'));
    put('projects/Broken/project.json', '{ "distribution": { "demo": true }, ');
    expect(() => check()).toThrow(/Broken: its project\.json .* carries "demo": true but is not a valid published demo manifest/);
  });

  it('deployPublic --demo aborts before anything is built', async () => {
    releaseCutBeforeFlag();
    const stageAndBuild = vi.fn();
    const cfg = { storageZone: 'z', region: 'storage.bunnycdn.com', storageKey: 'K', accountKey: '', pullZoneId: '', remotePath: '', googleAnalyticsId: '', newsApiUrl: '' };
    await expect(deployPublic(cfg, { path: 'dev', demo: true, force: true, skipProbe: true, noSmoke: true }, { releaseMarker: null,
      privateRoot, git: realGit, demoReferenceGit: realGit, env: {}, stageAndBuild,
      generateFeatures: vi.fn(), reportPhase: vi.fn(), sleep: async () => {},
      acquireLock: async () => ({ release: async () => {} }),
    })).rejects.toThrow(/Workcell \(code workcell\)/);
    expect(stageAndBuild).not.toHaveBeenCalled();
  });
});
