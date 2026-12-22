// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stageFilteredSourceTree } from '../scripts/_workspace-lib.mjs';
import { stageHostedProject } from '../scripts/_bunny-lib.mjs';
import { planDemoProjects, stageDemoProjects, type DemoProjectsGit } from '../scripts/_demo-projects.mjs';
import { main as publishProject } from '../scripts/publish-project.mjs';
import { deployPrivate } from '../scripts/bunny-deploy.mjs';
// @ts-expect-error - deployPublic is outside the declared CLI surface.
import { deployPublic } from '../scripts/bunny-deploy.mjs';
import {
  assertProjectDistributable, isDevDemoSource, parseLibrarySourceArgs, planProjectLibraries,
} from '../scripts/lib/rv-library-trim.mjs';
import { validateProject } from '../scripts/validate-project.mjs';
import { glbWithNodeExtras } from './fixtures/library-trim/library-trim-fixture';

let root: string, projectsDir: string, destinationRoot: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rv-example-exclusion-'));
  projectsDir = join(root, 'projects');
  destinationRoot = join(root, 'stage');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function project(id: string, kind: string, fields: Record<string, unknown> = {}) {
  const dir = join(projectsDir, id);
  mkdirSync(dir, { recursive: true });
  const manifest = { schemaVersion: 2, id, name: id, canonicalName: id, code: id, kind, documents: [], ...fields };
  writeFileSync(join(dir, 'project.json'), JSON.stringify(manifest));
  return { dir, manifest };
}

const documentRow = { id: 'model', name: 'Model', path: 'model.glb' };
function model(dir: string, components: Record<string, unknown>) {
  writeFileSync(join(dir, documentRow.path), glbWithNodeExtras([components]));
}

function workspace(projectKeys: string[], libraries: Record<string, string> = {}) {
  return stageFilteredSourceTree({
    privateRoot: root, coreRoot: join(root, 'core'), projectKey: projectKeys[0]!, projectKeys,
    destinationRoot, librarySources: { projectsDir, libraries },
  });
}

describe('publication-only source selection', () => {
  it.each([{ keys: ['curated'] }, { keys: ['plant', 'curated'] }])('checks $keys before copying', ({ keys }) => {
    project('plant', 'customer');
    project('curated', 'examples');
    expect(() => workspace(keys)).toThrow(/workspace.*examples/);
    expect(existsSync(destinationRoot)).toBe(false);
  });

  it.each(['unused', 'used', 'transitive', 'explicit', 'embedded', 'embedded-bom', 'embedded-malformed'])('blocks %s libraries in staging and hosted copies', async way => {
    const { dir: forbidden } = project('curated', 'examples', { documents: [documentRow] });
    model(forbidden, {});
    const { dir } = project('plant', 'customer', {
      documents: [documentRow],
      libraries: way.startsWith('embedded') || way === 'explicit' ? [] : [{ projectId: way === 'transitive' ? 'parts' : 'curated' }],
    });
    model(dir, way === 'used' ? { AssetReference: { sourceId: 'curated', providerId: 'library-projects', assetId: 'model' } } : {});
    if (way === 'transitive') project('parts', 'library', { libraries: [{ projectId: 'curated' }] });
    if (way.startsWith('embedded')) {
      const stale = project('plant/libraries/stale', 'examples');
      if (way === 'embedded-bom') writeFileSync(join(stale.dir, 'project.json'), '\uFEFF' + JSON.stringify(stale.manifest));
      if (way === 'embedded-malformed') writeFileSync(join(stale.dir, 'project.json'), '{');
    }
    const refusal = way === 'embedded-malformed'
      ? 'unreadable project.json in ' + join(dir, 'libraries', 'stale') : 'declares kind "examples"';
    const { libraries } = parseLibrarySourceArgs(way === 'explicit' ? ['--library', 'alias=' + forbidden] : []);
    expect(() => workspace(['plant'], libraries)).toThrow(refusal);
    expect(existsSync(destinationRoot)).toBe(false);
    await expect(stageHostedProject({ distDir: root, projectDir: dir, librarySources: { projectsDir, libraries } }))
      .rejects.toThrow(refusal);
    expect(() => planProjectLibraries(dir, { projectsDir, libraries })).toThrow(refusal);
  });

  it('refuses a hosted root even under a different code', async () => {
    const { dir } = project('curated', 'examples');
    await expect(stageHostedProject({ distDir: root, projectDir: dir })).rejects.toThrow(/hosted staging.*examples/);
  });

  it('allows ordinary customers and attached libraries alongside unrelated examples', () => {
    project('curated', 'examples');
    project('parts', 'library');
    const { dir } = project('plant', 'customer', { libraries: [{ projectId: 'parts' }] });
    assertProjectDistributable(dir, { projectsDir }, 'workspace');
    expect(planProjectLibraries(dir, { projectsDir }).libraries.map(lib => lib.projectId)).toEqual(['parts']);
  });

  it.each([
    { kind: 'customer', code: 'examples', refusal: /reserved/ },
    { kind: 'examples', code: 'ordinary', refusal: /declares kind "examples"/ },
  ])('refuses $kind with code $code before either publisher stages or contacts storage', async ({ kind, code, refusal }) => {
    const { dir } = project('curated', kind, { code });
    expect(validateProject(dir).errors).toEqual([]);
    const io = vi.fn((): never => { throw new Error('unexpected publishing I/O'); });
    const client = { listRecursive: io, getFileIfExists: io, putFile: io, deleteFile: io, purge: io };
    const deps = { client, stageHostedProject: io, stageAndBuild: io, prepareHostedDeployment: io };
    await expect(publishProject(['--projects-dir', projectsDir, '--project', 'curated', '--no-build'],
      { ...deps, root, env: {} })).rejects.toThrow(refusal);
    await expect(deployPrivate({}, { projectsDir, project: 'curated' }, deps)).rejects.toThrow(refusal);
    expect(io).not.toHaveBeenCalled();
  });

  it.each(['/Examples/p/', 'examples/../other', 'other/../examples/p', 'other\\..\\EXAMPLES'])(
    'refuses a reserved public --path %s before staging', async path => {
      const stageAndBuild = vi.fn((): never => { throw new Error('unexpected staging'); });
      await expect(deployPublic({}, { path }, { stageAndBuild })).rejects.toThrow(/reserved/);
      expect(stageAndBuild).not.toHaveBeenCalled();
    });

  it('refuses a non-string public destination', async () => {
    await expect(deployPublic({}, { path: 42 })).rejects.toThrow(/target code must be a string/);
  });

  it('rechecks the actual demo sources after planning, before the first copy', () => {
    const git: DemoProjectsGit = args => ({ status: 0, stdout: args[0] === 'ls-files' ? 'projects/cell/project.json\0' : '' });
    const demo = { distribution: { demo: true } };
    project('cell', 'demo', demo);
    const plan = planDemoProjects(root, { git });
    expect(plan.projects).toHaveLength(1);
    project('cell', 'examples', demo);
    expect(() => planDemoProjects(root, { git })).toThrow(/examples/);
    expect(() => stageDemoProjects(destinationRoot, plan, { appLibraryStaged: false })).toThrow(/examples/);
    project('cell', 'demo', { ...demo, libraries: [{ projectId: 'curated' }] });
    project('curated', 'examples');
    expect(() => planDemoProjects(root, { git, librarySources: { projectsDir } })).toThrow(/examples/);
    expect(existsSync(destinationRoot)).toBe(false);
  });

  it('excludes marked and explicitly named dev demos, including their libraries', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const kind of ['examples', 'demo']) {
        const { manifest } = project('cell', kind, { code: 'robot' });
        for (const named of ['cell', 'robot']) {
          expect(isDevDemoSource(projectsDir, 'cell', manifest, new Set([named]))).toBe(kind === 'demo');
        }
        const marked = project('cell', kind, { distribution: { demo: true } });
        expect(isDevDemoSource(projectsDir, 'cell', marked.manifest, new Set())).toBe(kind === 'demo');
      }
      project('curated', 'examples');
      const { manifest } = project('cell', 'demo', { libraries: [{ projectId: 'curated' }] });
      expect(isDevDemoSource(projectsDir, 'cell', manifest, new Set(['cell']))).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('cell'), expect.objectContaining({
        message: expect.stringMatching(/dev demo.*kind "examples"/),
      }));
    } finally { warn.mockRestore(); }
  });
});

describe('example validation', () => {
  const live = (path: string) => `project.json.${path}: live interface or connector configuration is forbidden for examples.`;
  it.each([
    { fields: { code: '' }, error: 'examples requires a non-empty code.' },
    { fields: { distribution: { demo: false } }, error: 'examples forbids distribution.demo.' },
    { fields: { showcase: {} }, error: 'project.json.showcase: showcase is forbidden for examples.' },
    { fields: { connect: {} }, error: live('connect') },
    { fields: { documents: [{ ...documentRow, showcase: {} }] }, error: 'project.json.documents.0.showcase: showcase is forbidden for examples.' },
    { fields: { documents: [{ ...documentRow, connectRef: 'io.json' }] }, error: live('documents.0.connectRef') },
    { fields: { settings: { connectors: [{}] } }, error: live('settings.connectors') },
    { fields: { documents: [{ ...documentRow, scriptRef: 'script.ts' }] }, error: live('documents.0.scriptRef') },
    { fields: { settings: { wsUrl: 'local' } }, error: live('settings.wsUrl') },
    { fields: { settings: { mqttHost: 'local' } }, error: live('settings.mqttHost') },
    { fields: { settings: { activeType: 'local' } }, error: live('settings.activeType') },
  ])('refuses $error', ({ fields, error }) => {
    const { dir, manifest } = project('curated', 'examples', { documents: [documentRow] });
    model(dir, {});
    writeFileSync(join(dir, 'io.json'), '{}');
    writeFileSync(join(dir, 'script.ts'), 'export {};');
    expect(validateProject(dir).errors).toEqual([]);
    writeFileSync(join(dir, 'project.json'), JSON.stringify({ ...manifest, ...fields }));
    expect(validateProject(dir).errors).toContain(error);
  });

  it.each([
    { OPCUAInterface: {} }, { SignalConnector: {} }, { ConnectSignal: {} }, { ConnectionMode: {} },
    { SignalLinks: { Mappings: [{ signal: 'run' }] } }, { Showcase: {} },
    { PLCProgram: { Code: 'fetch("https://example.test/")' } },
    { Macros: [{ args: { valueJson: '{"connectRef":"io.json"}' } }] },
    { Macros: [{ steps: [{ command: 'editor.addComponent', args: { componentType: 'MQTTInterface' } }] }] },
  ])('inspects GLB components and recorded actions %j', components => {
    const { dir } = project('curated', 'examples', { documents: [documentRow] });
    model(dir, components);
    expect(validateProject(dir).errors.join(' ')).toMatch(/live interface|internal signal|showcase/);
  });
});

const gallery = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../src/core/project/project-store', () => ({ getProjectStore: () => gallery.store }));
it.each(['', '?projectUrl=/examples/p/'])('omits the open showcase source at /%s', async query => {
  const { readGallerySources } = await import('../src/core/hmi/welcome-gallery/welcome-gallery-sources');
  const current = { id: 'curated', kind: 'examples', documents: [{ ...documentRow, showcase: { title: 'Hidden' } }] };
  gallery.store = {
    getBundledRegistry: () => ({ ready: Promise.resolve(), list: () => [] }),
    getProject: () => current, getBackend: () => ({}),
  };
  vi.stubGlobal('location', { href: 'https://example.test/' + query });
  try {
    expect(await readGallerySources()).toEqual([]);
    current.kind = 'demo';
    expect(await readGallerySources()).toHaveLength(1);
  } finally { vi.unstubAllGlobals(); }
});
