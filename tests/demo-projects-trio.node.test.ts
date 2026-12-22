// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as deploy from '../scripts/bunny-deploy.mjs';
import * as demos from '../scripts/_demo-projects.mjs';
import { glbWithNodeExtras } from './fixtures/library-trim/library-trim-fixture';

// Runtime seams include options not yet exposed by the hand-maintained declarations.
const { deployPublic, probeDemoProjects } = deploy as unknown as {
  deployPublic(cfg: unknown, opts: unknown, deps: Record<string, unknown>): Promise<void>;
  probeDemoProjects(opts: Record<string, unknown>): Promise<{ ok: boolean; findings: string[]; checks: string[] }>;
};
const complete = demos.assertDemoProjectsComplete as unknown as (
  plan: unknown, root: string, options: Record<string, unknown>,
) => { ref: string; notices: { folder?: string; code?: string; warning?: string }[] };

describe('demo trio selection and probe retries', () => {
  let work: string;
  let root: string;
  let privateRoot: string;
  const branch = 'release/9.9.9';
  const manifest = (code: string) => ({
    schemaVersion: 2, id: `prj_${code.replace(/-/g, '_')}`, code, name: code, distribution: { demo: true }, libraries: [],
    documents: [{ id: 'doc_cell', name: code, path: 'models/cell.glb' }],
    settings: { start: { document: 'doc_cell' } },
  });
  function put(path: string, bytes: string | Uint8Array) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  function project(base: string, folder: string, code: string) {
    put(join(base, 'projects', folder, 'project.json'), JSON.stringify(manifest(code)));
    put(join(base, 'projects', folder, 'models/cell.glb'), glbWithNodeExtras([{}]));
  }
  const git = vi.fn((args: string[], cwd: string) => {
    expect(cwd).toBe(privateRoot);
    if (args[0] === 'ls-files') return { status: 0, stdout: 'projects/Release/project.json\0projects/Release/models/cell.glb\0' };
    if (args[0] === 'log') return { status: 0, stdout: 'a'.repeat(40) };
    if (args[0] === 'status') return { status: 0, stdout: '' };
    if (args[0] === 'ls-tree') return { status: 0, stdout: args[2].startsWith('origin/main:') ? 'Release\nFuture' : 'Release' };
    if (args[0] === 'show') return { status: 0, stdout: JSON.stringify(manifest(args[1].includes('/Future/') ? 'future-demo' : 'release-demo')) };
    return { status: 0, stdout: branch };
  });
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rv-demo-trio-'));
    root = join(work, 'trio', 'realvirtual-WebViewer~');
    privateRoot = join(work, 'trio', 'realvirtual-WebViewer-Private~');
    mkdirSync(root, { recursive: true });
    project(privateRoot, 'Release', 'release-demo');
    put(join(work, 'trio', '.rv-release.json'), JSON.stringify({ version: '9.9.9', repos: { private: { path: privateRoot, branch } } }));
    git.mockClear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(work, { recursive: true, force: true });
  });

  it('plans only the trio Private projects and logs deliberately allowed main-only notices before building', async () => {
    const canonical = join(work, 'canonical');
    project(canonical, 'Decoy', 'decoy-demo');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stageAndBuild = vi.fn(() => { throw new Error('preflight finished'); });
    await expect(deployPublic({}, { path: 'demo', demo: true, dryRun: true }, {
      root, privateRoot: canonical, git, demoReferenceGit: git, env: { RV_DEMO_PROJECTS_ALLOW_MISSING: 'Future' },
      stageAndBuild, reportPhase: vi.fn(), generateFeatures: vi.fn(),
    })).rejects.toThrow('preflight finished');
    expect(stageAndBuild).toHaveBeenCalledOnce();
    const output = log.mock.calls.flat().join('\n');
    expect(output).toContain(`Private root: ${privateRoot} (release trio)`);
    expect(output).toContain('release-demo (Release)');
    expect(output).not.toContain('decoy-demo');
    expect(output).toContain(`NOTICE: demo:true project Future (code future-demo) exists on origin/main but is not in ${branch} - pick it onto the release branch if it should ship`);
  });

  it('aborts on a main-only demo before building and uses the marker version', async () => {
    put(join(work, 'trio', '.rv-release.json'), JSON.stringify({ version: '8.7.6', repos: { private: { path: privateRoot, branch } } }));
    const stageAndBuild = vi.fn();
    await expect(deployPublic({}, { path: 'demo', demo: true, dryRun: true }, {
      root, git, demoReferenceGit: git, env: {}, stageAndBuild,
      reportPhase: vi.fn(), generateFeatures: vi.fn(),
    })).rejects.toThrow(/Future.*release-cut\.mjs pick 8\.7\.6 --repo private.*RV_DEMO_PROJECTS_ALLOW_MISSING/);
    expect(stageAndBuild).not.toHaveBeenCalled();
  });

  it.each(['Future', 'future-demo'])('allows a main-only omission by %s and returns a notice', (allowed) => {
    const plan = demos.planDemoProjects(privateRoot, { git });
    expect(complete(plan, privateRoot, { git, env: { RV_DEMO_PROJECTS_ALLOW_MISSING: allowed }, referenceRef: branch }))
      .toMatchObject({ ref: branch, notices: [{ folder: 'Future', code: 'future-demo' }] });
  });

  it('uses a literal sha placeholder if the main history lookup fails', () => {
    const plan = demos.planDemoProjects(privateRoot, { git });
    const noHistory = (args: string[], cwd: string) => args[0] === 'log'
      ? { status: 1, stdout: '' } : git(args, cwd);
    expect(() => complete(plan, privateRoot, { git: noHistory, env: {}, referenceRef: branch }))
      .toThrow('pick 9.9.9 --repo private --sha <sha>');
  });

  it('rejects a marker pointing outside the trio sibling', async () => {
    put(join(work, 'trio', '.rv-release.json'), JSON.stringify({ repos: { private: { path: work, branch } } }));
    await expect(deployPublic({}, { path: 'demo', demo: true }, { root, stageAndBuild: vi.fn() }))
      .rejects.toThrow('must name the trio Private sibling');
  });

  it('explicit no-marker uses the injected Private root below a fabricated ancestor marker', async () => {
    const injected = join(work, 'injected-private');
    project(injected, 'Release', 'injected-demo');
    const injectedGit = vi.fn((args: string[], cwd: string) => {
      expect(cwd).toBe(injected);
      return git(args, privateRoot);
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stageAndBuild = vi.fn(() => { throw new Error('isolated preflight finished'); });
    await expect(deployPublic({}, { path: 'demo', demo: true, dryRun: true }, {
      root, releaseMarker: null, privateRoot: injected, git: injectedGit,
      stageAndBuild, reportPhase: vi.fn(), generateFeatures: vi.fn(),
    })).rejects.toThrow('isolated preflight finished');
    expect(injectedGit).toHaveBeenCalled();
    expect(stageAndBuild).toHaveBeenCalledOnce();
    const output = log.mock.calls.flat().join('\n');
    expect(output).toContain(`Private root: ${injected}`);
    expect(output).toContain('injected-demo (Release)');
    expect(output).not.toContain('release-demo');
  });

  it.each(['marker', 'root'])('accepts a junction in the %s path when it names the native sibling', async (side) => {
    const alias = join(work, 'trio-alias');
    symlinkSync(dirname(root), alias, process.platform === 'win32' ? 'junction' : 'dir');
    const markerPrivate = side === 'marker' ? join(alias, 'realvirtual-WebViewer-Private~') : privateRoot;
    put(join(dirname(root), '.rv-release.json'), JSON.stringify({ repos: { private: { path: markerPrivate, branch } } }));
    const stageAndBuild = vi.fn(() => { throw new Error('preflight finished'); });
    await expect(deployPublic({}, { path: 'demo', demo: true, dryRun: true }, {
      root: side === 'root' ? join(alias, 'realvirtual-WebViewer~') : root,
      git: (args: string[], cwd: string) => { expect(cwd).toBe(markerPrivate); return git(args, privateRoot); },
      stageAndBuild, reportPhase: vi.fn(), generateFeatures: vi.fn(),
    })).rejects.toThrow('preflight finished');
    expect(stageAndBuild).toHaveBeenCalledOnce();
  });

  it.skipIf(process.platform !== 'win32')('accepts a marker with different path casing on Windows', async () => {
    const markerPath = privateRoot.toUpperCase();
    put(join(work, 'trio', '.rv-release.json'), JSON.stringify({ repos: { private: { path: markerPath, branch } } }));
    const stageAndBuild = vi.fn(() => { throw new Error('preflight finished'); });
    await expect(deployPublic({}, { path: 'demo', demo: true, dryRun: true }, {
      root, stageAndBuild, reportPhase: vi.fn(), generateFeatures: vi.fn(),
      env: { RV_DEMO_PROJECTS_ALLOW_MISSING: 'Future' },
      git: (args: string[]) => git(args, privateRoot),
    })).rejects.toThrow('preflight finished');
    expect(stageAndBuild).toHaveBeenCalledOnce();
  });

  it.each(['enumeration', 'blob read', 'JSON parse'])('logs advisory reference %s failures as NOTICE and continues', async (failure) => {
    const referenceGit = (args: string[], cwd: string) => {
      if (failure === 'enumeration' && args[0] === 'ls-tree' && args[2].startsWith('origin/main:')) {
        return { status: 1, stdout: '' };
      }
      if (args[0] === 'show' && args[1].startsWith('origin/main:') && args[1].includes('/Future/')) {
        if (failure === 'blob read') return { status: 1, stdout: '' };
        if (failure === 'JSON parse') return { status: 0, stdout: '{ broken' };
      }
      return git(args, cwd);
    };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stageAndBuild = vi.fn(() => { throw new Error('preflight finished'); });
    await expect(deployPublic({}, { path: 'demo', demo: true, dryRun: true }, {
      root, git, demoReferenceGit: referenceGit, env: {}, stageAndBuild,
      reportPhase: vi.fn(), generateFeatures: vi.fn(),
    })).rejects.toThrow('preflight finished');
    expect(stageAndBuild).toHaveBeenCalledOnce();
    expect(log.mock.calls.flat().join('\n')).toMatch(failure === 'enumeration'
      ? /NOTICE: .*origin\/main.*cannot enumerate projects/
      : failure === 'blob read'
        ? /NOTICE: .*origin\/main.*cannot read projects\/Future\/project.json/
        : /NOTICE: .*origin\/main.*invalid JSON in projects\/Future\/project.json/);
  });

  it('blocks main-only demos while release-branch omissions still block', () => {
    const plan = demos.planDemoProjects(privateRoot, { git });
    expect(() => complete(plan, privateRoot, { git, env: {}, referenceRef: branch }))
      .toThrow(/Future \(code future-demo\).*release-cut\.mjs pick 9\.9\.9 --repo private --sha a{40}.*RV_DEMO_PROJECTS_ALLOW_MISSING=Future/);
    const releaseWithMissing = (args: string[], cwd: string) => args[0] === 'ls-tree' && args[2].startsWith(`${branch}:`)
      ? { status: 0, stdout: 'Release\nFuture' } : git(args, cwd);
    expect(() => complete(plan, privateRoot, { git: releaseWithMissing, env: {}, referenceRef: branch }))
      .toThrow(/Future.*flagged distribution.demo: true on release\/9.9.9/);
    expect(() => complete(plan, privateRoot, { git, env: {} })).toThrow(/Future/);
    expect(() => complete(plan, privateRoot, { git, env: { RV_DEMO_PROJECTS_REF: 'origin/main' }, referenceRef: branch }))
      .toThrow(/Future/);
    expect(complete(plan, privateRoot, { git, env: { RV_DEMO_PROJECTS_REF: 'none' }, referenceRef: branch }).ref).toBe('none');
  });

  function probeFixture() {
    const distDir = join(work, 'dist');
    put(join(distDir, 'projects/release-demo/project.json'), JSON.stringify(manifest('release-demo')));
    put(join(distDir, 'demo-projects.json'), '{"projects":[]}');
    return { baseUrl: 'https://example.invalid/demo/', distDir, plan: { projects: [{ code: 'release-demo' }] } };
  }
  it('retries the whole set after two stale responses and returns only the successful checks', async () => {
    const fixture = probeFixture();
    let attempt = 0;
    const fetchImpl = vi.fn(async (url: string, opts: { method: string }) => {
      if (url.endsWith('/project.json')) attempt++;
      const stale = attempt <= 2;
      const rel = url.split('/demo/')[1];
      return { status: stale && opts.method === 'HEAD' ? 404 : 200,
        text: async () => stale ? 'stale' : readFileSync(join(fixture.distDir, rel), 'utf8') };
    });
    const sleep = vi.fn(async (_ms: number) => {});
    const result = await probeDemoProjects({ ...fixture, fetchImpl, sleep });
    expect(result).toMatchObject({ ok: true, findings: [] });
    expect(result.checks).toHaveLength(3);
    expect(fetchImpl).toHaveBeenCalledTimes(9);
    expect(sleep.mock.calls).toEqual([[2000], [4000]]);
  });

  it('stops after five attempts with only the last findings and checks', async () => {
    const fixture = probeFixture();
    let attempt = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('/project.json')) attempt++;
      return { status: 500 + attempt, text: async () => '' };
    });
    const sleep = vi.fn(async (_ms: number) => {});
    const result = await probeDemoProjects({ ...fixture, fetchImpl, sleep });
    expect(result.ok).toBe(false);
    expect(result.findings).toHaveLength(3);
    expect(result.findings.every((line) => line.includes('HTTP 505'))).toBe(true);
    expect(result.checks).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(15);
    expect(sleep).toHaveBeenCalledTimes(4);
  });
});
