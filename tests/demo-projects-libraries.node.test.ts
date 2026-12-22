// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { planDemoProjects, stageDemoProjects, type DemoProjectsGit } from '../scripts/_demo-projects.mjs';
import { parseLibrarySourceArgs, type LibrarySources } from '../scripts/lib/rv-library-trim.mjs';
import * as bunnyDeploy from '../scripts/bunny-deploy.mjs';
import { glbWithNodeExtras } from './fixtures/library-trim/library-trim-fixture';
import { assertDemoAppLibrary } from '../scripts/lib/rv-app-library-curation.mjs';
import { nativeConsentKey } from '../src/core/engine/rv-native-consent-key';

const ID = 'prj_realvirtual_hosted_library';
const TOOL = 'tool-change/robot-tool-change-demo.glb';
const AXIS = 'dual-crx-bar/dual-crx-bar.glb';
const ref = (assetId: string, sourceId = ID) => ({
  nodeId: `node_${assetId}`, AssetReference: { assetId, providerId: 'library-projects', sourceId },
  storedAddress: 'placement#target-node',
});
const json = (root: string) => JSON.parse(readFileSync(join(root, 'project.json'), 'utf8'));
function put(root: string, rel: string, bytes: string | Uint8Array) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), bytes);
}
function files(root: string, prefix = ''): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap(entry => {
    const rel = `${prefix}${entry.name}`;
    return entry.isDirectory() ? files(root, `${rel}/`) : [rel];
  }).sort();
}
const snapshot = (root: string) => files(root).map(rel => [rel, readFileSync(join(root, rel)).toString('base64')]);

describe('demo projects with trimmed libraries', () => {
  let work: string;
  let privateRoot: string;
  let demo: string;
  let library: string;
  let dist: string;
  let calls: Array<{ args: string[]; cwd: string }>;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rv-demo-library-'));
    privateRoot = join(work, 'private');
    demo = join(privateRoot, 'projects', 'DemoRobotics');
    library = join(work, 'sources', 'FolderDoesNotDecideIdentity');
    dist = join(work, 'dist');
    calls = [];
    put(demo, 'project.json', JSON.stringify({
      schemaVersion: 2, id: 'prj_demo', code: 'demorobotics', name: 'Robotics', kind: 'demo',
      distribution: { demo: true }, libraries: [{ projectId: ID, label: 'Hosted', unknown: 'kept' }],
      documents: [{ id: 'doc_tool', name: 'Tool change', path: TOOL }, { id: 'doc_axis', path: AXIS }],
      settings: { start: { document: 'doc_tool' } }, unknown: { preserved: true },
    }, null, 2));
    put(demo, TOOL, glbWithNodeExtras([ref('robots-ur10e')]));
    put(demo, AXIS, glbWithNodeExtras([ref('robots-linear-axis')]));
    put(demo, 'third-party/LICENSE-ur_description.txt', 'UR licence fixture');
    put(demo, 'third-party/LICENSE-fanuc_description.txt', 'Fanuc licence fixture');
    const documents = [
      { id: 'robots-ur10e', path: 'Robots/UniversalRobots-UR10e.glb', thumbnail: '.thumbnails/ur.webp', settingsPath: 'ur.settings.json', license: { spdx: 'BSD-3-Clause' }, attribution: 'Universal Robots A/S' },
      { id: 'robots-linear-axis', path: 'Robots/LinearAxis.glb', thumbnail: '.thumbnails/axis.webp', license: 'realvirtual-library-1.0', attribution: 'realvirtual GmbH' },
      { id: 'unused', path: 'Unused.glb', thumbnail: '.thumbnails/unused.webp' },
    ];
    put(library, 'project.json', JSON.stringify({ schemaVersion: 2, id: ID, kind: 'library', libraries: [], documents }));
    for (const row of documents) {
      put(library, row.path, glbWithNodeExtras([{ nodeId: `authored_${row.id}`, address: '#original-node' }]));
      put(library, row.thumbnail, `preview ${row.id}`);
    }
    put(library, 'ur.settings.json', '{}');
    put(library, 'licenses/ur.txt', 'General propagation is deferred by the binding addendum');
  });
  afterEach(() => { vi.restoreAllMocks(); rmSync(work, { recursive: true, force: true }); });

  function git(overrides: { branch?: string; dirty?: string; head?: string; upstream?: string; fail?: string } = {}): DemoProjectsGit {
    return (args, cwd) => {
      calls.push({ args, cwd });
      if (cwd === privateRoot) {
        if (args[0] === 'ls-files') return { status: 0, stdout: files(privateRoot).filter(rel => rel.startsWith(`${args.at(-1)}/`)).join('\0') + '\0' };
        expect(args[0]).toBe('status');
        return { status: 0, stdout: '' };
      }
      expect(cwd).toBe(library);
      if (args[0] === overrides.fail) return { status: 128, stdout: '' };
      if (args[0] === 'symbolic-ref') return { status: 0, stdout: overrides.branch ?? 'main' };
      if (args[0] === 'status') {
        expect(args).toEqual(['status', '--porcelain=v1', '--untracked-files=all']);
        return { status: 0, stdout: overrides.dirty ?? '' };
      }
      if (args[0] === 'rev-parse') return { status: 0, stdout: args.at(-1) === 'HEAD' ? overrides.head ?? 'a'.repeat(40) : overrides.upstream ?? 'a'.repeat(40) };
      expect(args).toEqual(['ls-files', '-z', '--', '.']);
      return { status: 0, stdout: files(library).join('\0') + '\0' };
    };
  }
  function sources(): LibrarySources { return parseLibrarySourceArgs(['--library', `${ID}=${library}`]); }
  function plan(librarySources = sources(), runGit = git()) {
    return planDemoProjects(privateRoot, { git: runGit, librarySources });
  }

  it('inventories a verified hosted Sandbox generator before the demo app is compiled', async () => {
    const code = 'function generate(v) { return { instances: [], nodes: [], messages: [] }; } // demo staged';
    put(library, 'Robots/LinearAxis.glb', glbWithNodeExtras([{ ParametricComponent: { Code: code } }]));
    const original = git();
    const proof: DemoProjectsGit = (args, cwd) => args[0] === 'config' && cwd === library
      ? { status: 0, stdout: 'https://git.realvirtual.io/rv-internal/realvirtual-library.git' } : original(args, cwd);
    const planned = plan(sources(), proof);
    expect(planned.trustedLibraryCodeKeys).toEqual([await nativeConsentKey('Sandbox', code)]);
    stageDemoProjects(dist, planned);
    expect(readFileSync(join(dist, 'projects/demorobotics/libraries', ID, 'Robots/LinearAxis.glb')))
      .toEqual(readFileSync(join(library, 'Robots/LinearAxis.glb')));
    expect(json(join(dist, 'projects/demorobotics')).trustedLibraryCodeKeys).toBeUndefined();
  });

  it('preflight rejects an omitted promised app CRX by document and asset id despite a hosted same-id row', () => {
    const app = join(work, 'app');
    const crx = { id: 'robots-fanuccrx-10ia-l', path: 'Robots/FanucCRX-10iA-L.glb', thumbnail: '.thumbnails/crx.webp' };
    put(app, 'project.json', JSON.stringify({ id: 'prj_realvirtual_library', documents: [crx] }));
    put(app, crx.path, glbWithNodeExtras([{ NodeId: 'app-crx' }])); put(app, crx.thumbnail, 'app-preview');
    const hosted = json(library); hosted.documents.push({ ...crx, path: 'HostedCRX.glb' });
    put(library, 'project.json', JSON.stringify(hosted)); put(library, 'HostedCRX.glb', glbWithNodeExtras([{ NodeId: 'hosted-crx' }]));
    put(demo, AXIS, glbWithNodeExtras([{ ...ref('robots-linear-axis'), AssetOverrides: { byAddress: {
      '#socket': { AssetReference: { assetId: crx.id } },
    } } }]));
    const planned = plan({ ...sources(), realvirtualLibraryDir: app });
    expect(planned.projects[0].libraryPlan!.libraries[0].documentIds).not.toContain(crx.id);
    expect(() => assertDemoAppLibrary(planned, app, { id: 'prj_realvirtual_library', documents: [] }))
      .toThrow(/doc_axis.*robots-fanuccrx-10ia-l.*omitted/);
    expect(existsSync(dist)).toBe(false);
    // Validate the final built artifact as well, before project staging writes.
    expect(() => stageDemoProjects(dist, planned)).toThrow(/doc_axis.*robots-fanuccrx-10ia-l/);
    expect(existsSync(dist)).toBe(false);
    put(dist, 'library/project.json', JSON.stringify(json(app)));
    put(dist, `library/${crx.path}`, readFileSync(join(app, crx.path)));
    put(dist, `library/${crx.thumbnail}`, 'app-preview');
    stageDemoProjects(dist, planned);
    expect(existsSync(join(dist, 'projects/demorobotics/libraries/prj_realvirtual_library'))).toBe(false);
    expect(readFileSync(join(dist, `library/${crx.path}`))).toEqual(readFileSync(join(app, crx.path)));
  });

  it.each(['explicit', 'projects-dir'])('ships only referenced parts using %s sources, preserving bytes, ids, hints and notices', (mode) => {
    const beforeDemo = snapshot(demo);
    const beforeLibrary = snapshot(library);
    const planned = plan(mode === 'explicit' ? sources() : { projectsDir: dirname(library) });
    expect(existsSync(dist)).toBe(false);
    stageDemoProjects(dist, planned);
    const output = join(dist, 'projects/demorobotics');
    const shippedLibrary = join(output, 'libraries', ID);
    expect(files(shippedLibrary)).toEqual([
      '.thumbnails/axis.webp', '.thumbnails/ur.webp', 'Robots/LinearAxis.glb',
      'Robots/UniversalRobots-UR10e.glb', 'project.json', 'ur.settings.json',
    ]);
    const shipped = json(shippedLibrary);
    expect(shipped.id).toBe(ID);
    expect(shipped.documents).toEqual(json(library).documents.slice(0, 2));
    for (const rel of files(shippedLibrary).filter(rel => rel !== 'project.json')) {
      expect(readFileSync(join(shippedLibrary, rel))).toEqual(readFileSync(join(library, rel)));
    }
    expect(json(output)).toMatchObject({ id: 'prj_demo', unknown: { preserved: true }, libraries: [
      { projectId: ID, hint: `libraries/${ID}/project.json`, label: 'Hosted', unknown: 'kept' },
    ] });
    for (const rel of [TOOL, AXIS, 'third-party/LICENSE-ur_description.txt', 'third-party/LICENSE-fanuc_description.txt']) {
      expect(readFileSync(join(output, rel))).toEqual(readFileSync(join(demo, rel)));
    }
    expect(snapshot(demo)).toEqual(beforeDemo);
    expect(snapshot(library)).toEqual(beforeLibrary);
    expect(calls.some(call => call.args[0] === 'fetch')).toBe(false);
  });

  it.each(['explicit', 'projects-dir'])('stages the GLB and thumbnail selected through a socket override using %s sources', mode => {
    const manifest = json(library);
    const row = { id: 'grippers-vacuumtool', path: 'Grippers/VacuumTool.glb', thumbnail: '.thumbnails/grippers-vacuumtool.webp', license: 'realvirtual-library-1.0' };
    manifest.documents.push(row);
    put(library, 'project.json', JSON.stringify(manifest));
    put(library, row.path, glbWithNodeExtras([{ nodeId: 'vacuum-tool', address: '#original-tcp' }]));
    put(library, row.thumbnail, 'preview vacuum tool');
    put(demo, TOOL, glbWithNodeExtras([{
      ...ref('robots-ur10e'), AssetOverrides: { byAddress: {
        '#0934d1a7-0000-4000-8000-000000000001': {
          AssetReference: { assetId: row.id, providerId: 'library-projects', sourceId: ID },
          ToolSeat: { Robot: { nodeId: 'original-robot' } },
        },
      } },
    }]));
    const beforeDemo = snapshot(demo);
    const beforeLibrary = snapshot(library);
    const planned = plan(mode === 'explicit' ? sources() : { projectsDir: dirname(library) });
    expect(planned.projects[0].libraryPlan!.libraries[0].documentIds).toEqual([
      'robots-ur10e', 'robots-linear-axis', 'grippers-vacuumtool',
    ]);
    stageDemoProjects(dist, planned);
    const output = join(dist, 'projects/demorobotics');
    const shippedLibrary = join(output, 'libraries', ID);
    expect(files(shippedLibrary)).toEqual([
      '.thumbnails/axis.webp', '.thumbnails/grippers-vacuumtool.webp', '.thumbnails/ur.webp',
      'Grippers/VacuumTool.glb', 'Robots/LinearAxis.glb', 'Robots/UniversalRobots-UR10e.glb',
      'project.json', 'ur.settings.json',
    ]);
    expect(json(shippedLibrary).documents).toEqual(manifest.documents.filter((doc: { id: string }) => doc.id !== 'unused'));
    for (const rel of files(shippedLibrary).filter(rel => rel !== 'project.json')) {
      expect(readFileSync(join(shippedLibrary, rel))).toEqual(readFileSync(join(library, rel)));
    }
    expect(readFileSync(join(output, TOOL))).toEqual(readFileSync(join(demo, TOOL)));
    expect(json(output).libraries[0].hint).toBe(`libraries/${ID}/project.json`);
    expect(snapshot(demo)).toEqual(beforeDemo);
    expect(snapshot(library)).toEqual(beforeLibrary);
  });

  it.each(['explicit', 'projects-dir'])('stages the same-library assetId-only socket tool using %s sources', mode => {
    const manifest = json(library);
    const parts = [
      { id: 'grippers-vacuumtool', path: 'Grippers/VacuumTool.glb', thumbnail: '.thumbnails/grippers-vacuumtool.webp', license: 'realvirtual-library-1.0' },
      { id: 'grippers-schunk-egh80', path: 'Grippers/SchunkEGH80.glb', thumbnail: '.thumbnails/grippers-schunk-egh80.webp', license: 'realvirtual-library-1.0' },
    ];
    manifest.documents.push(...parts);
    put(library, 'project.json', JSON.stringify(manifest));
    for (const row of parts) {
      put(library, row.path, glbWithNodeExtras([{ NodeId: `authored-${row.id}` }]));
      put(library, row.thumbnail, `preview ${row.id}`);
    }
    put(demo, TOOL, glbWithNodeExtras([{
      ...ref('robots-ur10e'), AssetOverrides: { byAddress: {
        '#0934d1a7-0000-4000-8000-000000000001': { AssetReference: { assetId: parts[0].id, providerId: 'library-projects', sourceId: ID } },
        '#21741127-434d-509c-879a-b2e9284d68ae': { AssetReference: { assetId: parts[1].id } },
      } },
    }]));
    const beforeDemo = snapshot(demo);
    const beforeLibrary = snapshot(library);
    const planned = plan(mode === 'explicit' ? sources() : { projectsDir: dirname(library) });
    expect(planned.projects[0].libraryPlan!.libraries[0].documentIds).toEqual([
      'robots-ur10e', 'robots-linear-axis', 'grippers-vacuumtool', 'grippers-schunk-egh80',
    ]);
    stageDemoProjects(dist, planned);
    const output = join(dist, 'projects/demorobotics');
    const shippedLibrary = join(output, 'libraries', ID);
    expect(json(shippedLibrary).documents).toEqual(manifest.documents.filter((row: { id: string }) => row.id !== 'unused'));
    for (const row of parts) {
      for (const rel of [row.path, row.thumbnail]) expect(readFileSync(join(shippedLibrary, rel))).toEqual(readFileSync(join(library, rel)));
    }
    expect(existsSync(join(shippedLibrary, 'Unused.glb'))).toBe(false);
    expect(readFileSync(join(output, TOOL))).toEqual(readFileSync(join(demo, TOOL)));
    expect(json(output).libraries[0].hint).toBe(`libraries/${ID}/project.json`);
    expect(snapshot(demo)).toEqual(beforeDemo);
    expect(snapshot(library)).toEqual(beforeLibrary);
  });

  it('names the demo, document, library and part when a source is missing, before staging', () => {
    let message = '';
    try { plan({}); } catch (error) { message = (error as Error).message; }
    for (const label of ['DemoRobotics', TOOL, ID, 'robots-ur10e']) expect(message).toContain(label);
    expect(existsSync(dist)).toBe(false);
  });

  it.each([
    { branch: 'feature', reason: /branch main/ },
    { fail: 'symbolic-ref', reason: /detached HEAD/ },
    { dirty: ' M project.json', reason: /clean.*untracked/ },
    { dirty: '?? draft.glb', reason: /clean.*untracked/ },
    { upstream: 'b'.repeat(40), reason: /HEAD must equal local origin\/main.*no fetch/ },
    { fail: 'rev-parse', reason: /cannot read HEAD/ },
    { fail: 'status', reason: /cannot inspect working tree/ },
  ])('refuses invalid source provenance $reason before staging', ({ reason, ...overrides }) => {
    let message = '';
    try { plan(sources(), git(overrides)); } catch (error) { message = (error as Error).message; }
    expect(message).toContain(library);
    expect(message).toMatch(reason);
    expect(existsSync(dist)).toBe(false);
  });

  it('refuses a missing local origin/main without fetching', () => {
    const base = git();
    const noOrigin: DemoProjectsGit = (args, cwd) => args.at(-1) === 'refs/remotes/origin/main'
      ? { status: 128, stdout: '' } : base(args, cwd);
    expect(() => plan(sources(), noOrigin)).toThrow(/local origin\/main is missing.*no fetch/);
    expect(existsSync(dist)).toBe(false);
  });

  it('rechecks all library sources before creating the staging directory', () => {
    let dirty = false;
    const base = git();
    const runGit: DemoProjectsGit = (args, cwd) => dirty && cwd === library && args[0] === 'status'
      ? { status: 0, stdout: '?? late.glb' } : base(args, cwd);
    const planned = plan(sources(), runGit);
    dirty = true;
    expect(() => stageDemoProjects(dist, planned)).toThrow(/working tree must be clean/);
    expect(existsSync(dist)).toBe(false);
  });

  it('ignores references in pruned devOnly documents even when their library is unlisted', () => {
    const manifest = json(demo);
    manifest.documents.push({ id: 'dev_doc', path: 'dev.glb', devOnly: true });
    put(demo, 'project.json', JSON.stringify(manifest));
    put(demo, 'dev.glb', glbWithNodeExtras([ref('unused'), ref('missing-part', 'prj_dev_library')]));
    stageDemoProjects(dist, plan());
    const output = join(dist, 'projects/demorobotics');
    expect(existsSync(join(output, 'dev.glb'))).toBe(false);
    expect(json(output).documents.map((row: { id: string }) => row.id)).toEqual(['doc_tool', 'doc_axis']);
    expect(json(join(output, 'libraries', ID)).documents.map((row: { id: string }) => row.id)).toEqual(['robots-ur10e', 'robots-linear-axis']);
    expect(existsSync(join(output, 'libraries/prj_dev_library'))).toBe(false);
  });

  it.each(['plugins', 'marker'])('still refuses %s before library resolution', (guard) => {
    if (guard === 'plugins') mkdirSync(join(demo, 'plugins'));
    else put(demo, 'project.json', JSON.stringify({ ...json(demo), 'rv-project/library-project-migration': null }));
    expect(() => plan({})).toThrow(guard === 'plugins' ? /plugins\// : /migration marker/);
    expect(existsSync(dist)).toBe(false);
  });

  it.each([
    { path: 'preview.js', reason: /cannot be published|forbidden extension/ },
    { path: '.trash/preview.webp', reason: /cannot be published/ },
    { path: 'preview.wasm', reason: /forbidden extension/ },
  ])('refuses forbidden selected library file $path', ({ path, reason }) => {
    const manifest = json(library);
    manifest.documents[0].thumbnail = path;
    put(library, 'project.json', JSON.stringify(manifest));
    put(library, path, 'preview');
    expect(() => plan()).toThrow(reason);
    expect(existsSync(dist)).toBe(false);
  });

  it('refuses a qualified reference whose library is not listed even with a configured source', () => {
    put(demo, 'project.json', JSON.stringify({ ...json(demo), libraries: [] }));
    expect(() => plan()).toThrow(/no shipped project lists that library/);
    expect(existsSync(dist)).toBe(false);
  });

  it('requires selected library files to be tracked, including ignored files', () => {
    const base = git();
    const untracked: DemoProjectsGit = (args, cwd) => cwd === library && args[0] === 'ls-files'
      ? { status: 0, stdout: files(library).filter(rel => rel !== '.thumbnails/ur.webp').join('\0') + '\0' }
      : base(args, cwd);
    expect(() => plan(sources(), untracked)).toThrow(/not tracked by Git/);
    expect(existsSync(dist)).toBe(false);
  });

  it('refuses an unreadable selected library model', () => {
    put(library, 'Robots/UniversalRobots-UR10e.glb', 'version https://git-lfs.github.com/spec/v1\noid sha256:123\nsize 42\n');
    expect(() => plan()).toThrow(/not a readable GLB/);
    expect(existsSync(dist)).toBe(false);
  });

  it('refuses an LFS pointer in a selected library preview', () => {
    put(library, '.thumbnails/ur.webp', 'version https://git-lfs.github.com/spec/v1\noid sha256:123\nsize 42\n');
    expect(() => plan()).toThrow(/LFS pointer/);
    expect(existsSync(dist)).toBe(false);
  });

  it('refuses a symlinked parent of a selected library preview', () => {
    const previews = join(work, 'linked-previews');
    put(previews, 'ur.webp', 'preview');
    symlinkSync(previews, join(library, 'previews'), process.platform === 'win32' ? 'junction' : 'dir');
    const manifest = json(library);
    manifest.documents[0].thumbnail = 'previews/ur.webp';
    put(library, 'project.json', JSON.stringify(manifest));
    expect(() => plan()).toThrow(/symlink/);
    expect(existsSync(dist)).toBe(false);
  });

  it.each(['explicit', 'projects-dir', 'env'])('passes %s library sources through public demo preflight before building', async mode => {
    const { deployPublic } = bunnyDeploy as unknown as {
      deployPublic(cfg: unknown, opts: unknown, deps: Record<string, unknown>): Promise<void>;
    };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const stageAndBuild = vi.fn(() => { throw new Error('preflight finished'); });
    await expect(deployPublic({}, {
      demo: true, dryRun: true, path: 'demo',
      ...(mode === 'explicit' ? { libraries: sources().libraries } : {}),
      ...(mode === 'projects-dir' ? { projectsDir: dirname(library) } : {}),
    }, {
      root: join(work, 'web'), privateRoot, releaseMarker: null, git: git(),
      env: mode === 'env' ? { BUNNY_PRIVATE_PROJECTS_DIR: dirname(library) } : {},
      stageAndBuild, generateFeatures: vi.fn(), reportPhase: vi.fn(),
    })).rejects.toThrow('preflight finished');
    expect(stageAndBuild).toHaveBeenCalledOnce();
    expect(calls.some(call => call.cwd === library && call.args[0] === 'symbolic-ref')).toBe(true);
    expect(existsSync(dist)).toBe(false);
  });
});
