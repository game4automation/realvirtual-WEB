// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * publish-project.node.test.ts — plan-604 §5.
 *
 * The publish path a DELIVERED workspace carries. Two things are worth a test here, and
 * the second one is the point of the plan:
 *
 *   1. the CLI's own decisions (arguments, project lookup, upload order, printed URL),
 *   2. that this path does not reach into internal tooling. A single import of
 *      `_workspace-lib.mjs` or `_rv-customers.mjs` would put the customer register and
 *      the delivery/tier machinery — material describing OTHER customers' arrangements —
 *      into every delivered workspace. That is not a style question, so it is a test and
 *      not a review habit.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  changedProjectDocuments,
  loadDotEnv,
  main,
  orderForUpload,
  parsePublishArguments,
  pickProject,
  publishedUrl,
  resolveProjectsDir,
} from '../scripts/publish-project.mjs';
import { collectLocalFiles, stageHostedProject } from '../scripts/_bunny-lib.mjs';
import { newProject } from '../src/core/project/rv-project-types';
import { stagedDocumentFetch } from './helpers/staged-document-fetch';
import { DEPLOY_DOCUMENT_SCRIPT_FILES } from './helpers/workspace-deploy-documents';

const SCRIPTS = resolve(__dirname, '..', 'scripts');
const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));
afterEach(() => vi.restoreAllMocks());

function fixtureProjects(names: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'rv-publish-'));
  temporary.push(root);
  const projects = join(root, 'projects');
  for (const name of names) {
    mkdirSync(join(projects, name), { recursive: true });
    writeFileSync(join(projects, name, 'project.json'), JSON.stringify({
      schemaVersion: 2, kind: 'customer', name, code: `${name.toLowerCase()}00000000000000000000000000`.slice(0, 32),
    }));
  }
  return projects;
}

describe('arguments', () => {
  it('accepts one Draco override and rejects conflicting overrides', () => {
    expect(parsePublishArguments(['--project', 'X', '--draco'])).toMatchObject({ draco: true });
    expect(parsePublishArguments(['--project', 'X', '--no-draco'])).toMatchObject({ draco: false });
    expect(() => parsePublishArguments(['--project', 'X', '--draco', '--no-draco'])).toThrow(/cannot be combined/);
  });
  it('reads the project, the flags and refuses an unknown one', () => {
    expect(parsePublishArguments(['--project', 'My Line'])).toMatchObject({
      help: false, list: false, project: 'My Line', build: true, dryRun: false, force: false,
    });
    expect(parsePublishArguments(['--list'])).toMatchObject({ list: true });
    expect(parsePublishArguments(['--project', 'X', '--no-build', '--dry-run', '--force']))
      .toMatchObject({ build: false, dryRun: true, force: true });
    expect(parsePublishArguments([])).toMatchObject({ help: true });
    expect(() => parsePublishArguments(['--publish'])).toThrow(/Unknown argument/);
    expect(() => parsePublishArguments(['--project'])).toThrow(/requires a value/);
    expect(() => parsePublishArguments(['--project', 'A', '--project', 'B'])).toThrow(/exactly one/);
    // a value that looks like a flag is a missing value, not a project called "--force"
    expect(() => parsePublishArguments(['--project', '--force'])).toThrow(/requires a value/);
  });
});

describe('credentials from .env', () => {
  it('reads this folder AND the workspace root, and never overrides a real shell value', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'rv-publish-env-'));
    temporary.push(workspace);
    const core = join(workspace, 'realvirtual-web');
    mkdirSync(core, { recursive: true });
    // the root is where someone who received a workspace actually puts credentials …
    writeFileSync(join(workspace, '.env'), 'BUNNY_STORAGE_ZONE=from-root\nBUNNY_STORAGE_KEY=root-key\n');
    // … and this folder wins over it, because it is the more specific of the two
    writeFileSync(join(core, '.env'), 'BUNNY_STORAGE_ZONE=from-core\n');

    const env: Record<string, string | undefined> = { BUNNY_REGION: 'storage.bunnycdn.com' };
    loadDotEnv(core, env);

    expect(env.BUNNY_STORAGE_ZONE).toBe('from-core');
    expect(env.BUNNY_STORAGE_KEY).toBe('root-key');
    // a value that was already there is left alone
    expect(env.BUNNY_REGION).toBe('storage.bunnycdn.com');
  });
});

describe('project lookup', () => {
  it('prefers the projects folder BESIDE the workspace, which is where a delivery puts it', () => {
    const projects = fixtureProjects(['Line1']);
    const workspace = dirname(projects);
    const viewer = join(workspace, 'realvirtual-web');
    mkdirSync(viewer, { recursive: true });
    expect(resolveProjectsDir({ root: viewer, env: {} })).toBe(projects);
    // explicit wins over both candidates
    expect(resolveProjectsDir({ root: viewer, env: { PROJECTS_DIR: projects } })).toBe(projects);
  });

  it('honours BUNNY_PRIVATE_PROJECTS_DIR even when the workspace has its own projects folder', () => {
    const projects = fixtureProjects(['Line1']);
    const viewer = join(dirname(projects), 'realvirtual-web');
    mkdirSync(viewer);
    const legacy = fixtureProjects(['Line2']);
    expect(resolveProjectsDir({ root: viewer, env: { BUNNY_PRIVATE_PROJECTS_DIR: legacy } })).toBe(legacy);
  });

  it('matches a project by name or folder, case-insensitively, and names the alternatives', () => {
    const entries = [
      { project: { name: 'My Line', code: 'a'.repeat(32) }, folderName: 'myline', projectDir: 'x' },
      { project: { name: 'Second', code: 'b'.repeat(32) }, folderName: 'second', projectDir: 'y' },
    ] as any[];
    expect(pickProject(entries, 'my line').project.name).toBe('My Line');
    expect(pickProject(entries, 'MYLINE').project.name).toBe('My Line');
    expect(() => pickProject(entries, 'Third')).toThrow(/This workspace has: "My Line", "Second"/);
    expect(() => pickProject([], 'Third')).toThrow(/\(none\)/);
  });
});

describe('upload order (the one contract shared with the internal pipeline)', () => {
  it('sends the project first and index.html last', () => {
    const files = [
      'index.html', 'assets/app-123.js', 'settings.json', 'p/project.json',
      'library/project.json', 'viewer.html', 'p/models/line.glb',
    ].map((rel) => ({ rel, size: 1, abs: rel }));

    expect(orderForUpload(files).map((file) => file.rel)).toEqual([
      'p/project.json',
      'p/models/line.glb',
      'assets/app-123.js',
      'settings.json',
      'library/project.json',
      'viewer.html',
      'index.html',
    ]);
  });
});

describe('what counts as a changed model (the model-only publish)', () => {
  const live = { documents: [
    { path: 'Machine.glb', sha256: 'aaa' },
    { path: 'Robot.glb', sha256: 'bbb' },
  ] };

  it('forces exactly the document whose sha256 moved, even at identical size', () => {
    const next = { documents: [
      { path: 'Machine.glb', sha256: 'aaa' },
      { path: 'Robot.glb', sha256: 'ccc' },
    ] };
    expect(changedProjectDocuments(JSON.stringify(next), JSON.stringify(live)))
      .toEqual(['p/Robot.glb']);
  });

  it('forces nothing when every hash matches — that is the fast publish', () => {
    expect(changedProjectDocuments(JSON.stringify(live), JSON.stringify(live))).toEqual([]);
  });

  it('forces everything on a first publish, an unparsable remote manifest or a missing hash', () => {
    expect(changedProjectDocuments(JSON.stringify(live), null))
      .toEqual(['p/Machine.glb', 'p/Robot.glb']);
    expect(changedProjectDocuments(JSON.stringify(live), 'not json'))
      .toEqual(['p/Machine.glb', 'p/Robot.glb']);
    const unhashed = { documents: [{ path: 'Machine.glb' }] };
    expect(changedProjectDocuments(JSON.stringify(unhashed), JSON.stringify(live)))
      .toEqual(['p/Machine.glb']);
  });

  it('normalises the manifest path into the staged rel', () => {
    const windowsish = { documents: [{ path: './sub/Machine.glb', sha256: 'zzz' }] };
    expect(changedProjectDocuments(JSON.stringify(windowsish), JSON.stringify(live)))
      .toEqual(['p/sub/Machine.glb']);
    expect(changedProjectDocuments('not json', JSON.stringify(live))).toEqual([]);
  });
});

describe('printed URL', () => {
  it('uses the configured hostname, and Bunny\'s own when there is none', () => {
    const code = 'c'.repeat(32);
    expect(publishedUrl(code, { zone: 'rv-partner-x', env: { RV_PUBLIC_BASE_URL: 'https://x.web.realvirtual.io/' } }))
      .toBe(`https://x.web.realvirtual.io/${code}/`);
    // no hostname configured: name where the files REALLY are rather than someone else's domain
    expect(publishedUrl(code, { zone: 'rv-partner-x', env: {} }))
      .toBe(`https://rv-partner-x.b-cdn.net/${code}/`);
  });
});

describe('workspace publish document integrity', () => {
  const documentRels = ['p/Model.glb', 'p/libraries/prj_shared/Part.glb', 'library/Stock.glb'];
  const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

  function publishFixture() {
    const projects = fixtureProjects(['Line']);
    const root = join(dirname(projects), 'realvirtual-web');
    const staging = join(root, 'staged');
    mkdirSync(join(root, 'dist'), { recursive: true });
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, 'index.html'), '<html><head></head></html>');
    const manifests = new Map<string, Buffer>();
    for (const rel of documentRels) {
      mkdirSync(dirname(join(staging, rel)), { recursive: true });
      writeFileSync(join(staging, rel), 'next');
      const manifestRel = `${posix.dirname(rel)}/project.json`;
      const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, documents: [
        { id: 'doc_model', path: posix.basename(rel), sha256: sha('next') },
      ] }));
      writeFileSync(join(staging, manifestRel), manifest);
      manifests.set(manifestRel, manifest);
    }
    const code = JSON.parse(readFileSync(join(projects, 'Line', 'project.json'), 'utf8')).code;
    const remote = collectLocalFiles(staging).map(({ rel, size }) => ({ rel, size, isDirectory: false }));
    const events: string[] = [];
    const client = {
      listRecursive: vi.fn(async () => remote),
      getFileIfExists: vi.fn(async (path: string) => manifests.get(path.slice(code.length + 1)) ?? null),
      putFile: vi.fn(async (_bytes: Uint8Array, path: string) => { events.push(`upload:${path}`); }),
      deleteFile: vi.fn(async () => {}),
      purge: vi.fn(async () => { events.push('purge'); return true; }),
    };
    vi.spyOn(console, 'log').mockImplementation((line: string) => { events.push(line.replace(/\u001b\[[0-9;]*m/g, '')); });
    const serve = stagedDocumentFetch(() => staging);
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      events.push(`fetch:${new URL(String(url)).pathname}`);
      return serve(url, init);
    });
    const deps = {
      root, env: { BUNNY_STORAGE_ZONE: 'fixture-zone', BUNNY_STORAGE_KEY: 'fixture-key', RV_PUBLIC_BASE_URL: 'https://example.test/nested' },
      client, stageHostedProject: vi.fn(async () => staging), fetchImpl, sleep: vi.fn(async (_ms: number) => {}),
    };
    const run = (...flags: string[]) => main(['--project', 'Line', '--no-build', ...flags], deps);
    const successRecords = () => events.filter(line => /\bdone\b/.test(line));
    return { run, deps, staging, manifests, code, events, successRecords, sha };
  }

  it('writes the success log record only after purge and all live documents match staged bytes', async () => {
    const f = publishFixture();
    await f.run();
    expect(f.successRecords()).toHaveLength(1);
    expect(f.deps.fetchImpl).toHaveBeenCalledTimes(documentRels.length);
    for (const rel of documentRels) {
      expect(f.events).toContain(`fetch:/nested/${f.code}/${rel}`);
      expect(f.deps.client.putFile.mock.calls.map(([, path]) => path)).not.toContain(`${f.code}/${rel}`);
    }
    const purge = f.events.indexOf('purge');
    const firstFetch = f.events.findIndex(event => event.startsWith('fetch:'));
    const lastFetch = f.events.map(event => event.startsWith('fetch:')).lastIndexOf(true);
    expect(firstFetch).toBeGreaterThan(purge);
    expect(f.events.findIndex(event => /\bdone\b/.test(event))).toBeGreaterThan(lastFetch);
    expect(existsSync(f.staging)).toBe(false);
  });

  it.each(documentRels)('rejects stale bytes for %s with both hashes and no success record', async (rel) => {
    const f = publishFixture();
    const serve = stagedDocumentFetch(() => f.staging);
    f.deps.fetchImpl.mockImplementation(async (url, init) => new URL(String(url)).pathname.endsWith(`/${rel}`)
      ? new Response('past') : serve(url, init));
    await expect(f.run()).rejects.toThrow(`${rel}: expected SHA-256 ${sha('next')}, received ${sha('past')}`);
    expect(f.deps.sleep.mock.calls.map(([ms]) => ms)).toEqual([2000, 4000, 6000, 8000]);
    expect(f.successRecords()).toHaveLength(0);
    expect(existsSync(f.staging)).toBe(false);
  });

  it('retries stale live bytes within the shared propagation window before reporting success', async () => {
    const f = publishFixture();
    const serve = stagedDocumentFetch(() => f.staging);
    f.deps.fetchImpl.mockImplementationOnce(async () => new Response('past'));
    f.deps.fetchImpl.mockImplementation((url, init) => serve(url, init));
    await f.run();
    expect(f.deps.sleep).toHaveBeenCalledExactlyOnceWith(2000);
    expect(f.successRecords()).toHaveLength(1);
  });

  it.each(['different hash', 'missing hash', 'missing document', 'missing manifest', 'malformed manifest', 'unreadable manifest'])(
    'uploads equal-size documents across all layouts when the live manifest has a %s', async (state) => {
      const f = publishFixture();
      f.deps.client.getFileIfExists.mockImplementation(async () => {
        if (state === 'unreadable manifest') throw new Error('fixture read failure');
        if (state === 'missing manifest') return null;
        if (state === 'malformed manifest') return Buffer.from('not json');
        const documents = state === 'missing document' ? [] : documentRels.map(rel => ({
          path: posix.basename(rel), ...(state === 'missing hash' ? {} : { sha256: sha('past') }),
        }));
        return Buffer.from(JSON.stringify({ documents }));
      });
      await f.run();
      const uploaded = f.deps.client.putFile.mock.calls.map(([, path]) => path);
      for (const rel of documentRels) expect(uploaded).toContain(`${f.code}/${rel}`);
      expect(f.successRecords()).toHaveLength(1);
    },
  );

  it('a dry run skips verification explicitly and makes no remote calls', async () => {
    const f = publishFixture();
    await f.run('--dry-run');
    expect(f.events.some(line => line.includes('[dry-run] live document verification skipped'))).toBe(true);
    for (const operation of Object.values(f.deps.client)) expect(operation).not.toHaveBeenCalled();
    expect(f.deps.fetchImpl).not.toHaveBeenCalled();
    expect(f.deps.stageHostedProject).not.toHaveBeenCalled();
    expect(f.successRecords()).toHaveLength(0);
  });
});

describe('hosted project scripts', () => {
  function fixture(target: { code?: string; kind?: string } = { kind: 'customer', code: 'a'.repeat(32) }) {
    const projects = fixtureProjects(['Line']);
    const dir = join(projects, 'Line');
    const root = join(dirname(projects), 'realvirtual-web');
    const dist = join(root, 'dist');
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, 'index.html'), '<html><head></head></html>');
    const manifest = { ...newProject('My Line'), ...target };
    const bind = (scriptRef: unknown) => writeFileSync(join(dir, 'project.json'), JSON.stringify({
      ...manifest, id: 'prj_line', extra: 'preserved',
      documents: [{ id: 'lineModel', path: 'line.bin', scriptRef }],
    }));
    bind('scripts/line.ts');
    writeFileSync(join(dir, 'line.bin'), 'model');
    mkdirSync(join(dir, 'scripts'));
    mkdirSync(join(dir, 'shared'));
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '#shared/*': ['./shared/*'] } } }));
    writeFileSync(join(dir, 'scripts/line.ts'),
      'import { message } from "#shared/helper"; import { strFromU8 } from "fflate"; export const value = strFromU8(message);');
    writeFileSync(join(dir, 'scripts/line.js'), 'stale');
    const change = (byte: number) => writeFileSync(join(dir, 'shared/helper.ts'), `export const message = new Uint8Array([${byte}]);`);
    change(65);
    const snapshot = (includeManifest = true) => collectLocalFiles(dir)
      .filter(f => includeManifest || f.rel !== 'project.json')
      .map(f => [f.rel, statSync(f.abs).mtimeMs, readFileSync(f.abs)]);
    const remote = new Map<string, Buffer>();
    const client = {
      listRecursive: async () => [...remote].map(([rel, bytes]) => ({ rel, size: bytes.length, isDirectory: false })),
      getFileIfExists: async (path: string) => remote.get(path.slice(path.indexOf('/') + 1)) ?? null,
      putFile: vi.fn(async (bytes: Uint8Array, path: string) => { remote.set(path.slice(path.indexOf('/') + 1), Buffer.from(bytes)); }),
      deleteFile: vi.fn(async () => {}), purge: vi.fn(async () => true),
    };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const runBuild = vi.fn(() => {});
    const copies: string[] = [];
    const stage = vi.fn<typeof stageHostedProject>(async options => {
      copies.push(options.projectDir);
      expect(options.projectDir).not.toBe(dir);
      return stageHostedProject(options);
    });
    const run = (reuse: boolean, overrides: Parameters<typeof main>[1] = {}) =>
      main(['--project', 'Line', ...(reuse ? ['--no-build'] : [])], {
        root, client, runBuild, stageHostedProject: stage,
        env: { BUNNY_STORAGE_ZONE: 'fixture', BUNNY_STORAGE_KEY: 'test' },
        fetchImpl: async () => new Response('model'), sleep: async () => {}, ...overrides,
      });
    const untouched = () => {
      expect(client.putFile).not.toHaveBeenCalled();
      expect(client.deleteFile).not.toHaveBeenCalled();
      expect(client.purge).not.toHaveBeenCalled();
    };
    return { dir, dist, bind, change, snapshot, run, client, runBuild, remote, copies, untouched };
  }

  it.each([{ code: 'a'.repeat(32), kind: undefined }, { code: 'a'.repeat(32), kind: '' },
    { code: 'InitechCollege', kind: 'customer' }, { code: 'festo', kind: 'customer' }])('publishes $code with kind "$kind" without changing identity', async target => {
    const f = fixture(target);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await f.run(false);
    expect(warn.mock.calls.filter(([line]) => String(line).includes('no kind'))).toHaveLength(target.kind ? 0 : 1);
    expect(f.remote.has('p/scripts/line.js')).toBe(true);
    expect([...f.remote.keys()].some(path => path.startsWith('p/libraries/'))).toBe(false);
    const saved = JSON.parse(readFileSync(join(f.dir, 'project.json'), 'utf8'));
    expect([saved.code, saved.kind]).toEqual([target.code, target.kind]);
    expect(saved.provenance.lastPublishedBy['bunny-private'].code).toBe(target.code);
  });

  it.each([{}, { code: 'festo' }, { code: 'InitechCollege' }, { code: 'examples', kind: 'customer' },
    ...['demo', 'internal', 'library', 'examples', 'other'].map(kind => ({ kind, code: 'b'.repeat(32) }))])
  ('refuses %j before build or upload', async target => {
    const f = fixture(target);
    await expect(f.run(false)).rejects.toThrow(/code|kind|reserved/);
    expect(f.runBuild).not.toHaveBeenCalled();
    f.untouched();
  });

  it('reports the selected broken manifest and ambiguous names or codes before building', async () => {
    const f = fixture();
    const other = join(dirname(f.dir), 'My Line');
    mkdirSync(other);
    writeFileSync(join(other, 'project.json'), JSON.stringify({ name: 'Other', code: 'a'.repeat(32) }));
    await expect(f.run(false)).rejects.toThrow(/Ambiguous project code/);
    writeFileSync(join(other, 'project.json'), JSON.stringify({ name: 'Line', code: 'festo' }));
    await expect(f.run(false)).rejects.toThrow(/Ambiguous project/);
    writeFileSync(join(f.dir, 'project.json'), '{');
    await expect(f.run(false)).rejects.toThrow(/Line.*project.json/);
    expect(f.runBuild).not.toHaveBeenCalled();
    f.untouched();
  });

  it.runIf(existsSync(resolve(SCRIPTS, '../../realvirtual-WebViewer-Private~/src')))('publishes a BOM manifest with scripts immediately after --init', async () => {
    const f = fixture({});
    const file = join(f.dir, 'project.json');
    writeFileSync(file, '\uFEFF' + readFileSync(file, 'utf8') + '\r\n');
    await main(['--init', '--project', 'Line'], { root: dirname(f.dist), env: { PROJECTS_DIR: dirname(f.dir) } });
    const initialized = readFileSync(file, 'utf8');
    expect(initialized.startsWith('\uFEFF')).toBe(true);
    const { code } = JSON.parse(initialized.slice(1));
    await f.run(true);
    expect(f.remote.has('p/scripts/line.js')).toBe(true);
    expect(JSON.parse(f.remote.get('p/project.json')!.toString())).toMatchObject({ kind: 'customer', code });
    const saved = readFileSync(file, 'utf8');
    expect(saved.startsWith('\uFEFF')).toBe(true);
    expect(JSON.parse(saved.slice(1)).provenance.lastPublishedBy['bunny-private'].code).toBe(code);
  });

  it('bundles the project package before the workspace version and the workspace version before the viewer', async () => {
    const f = fixture();
    writeFileSync(join(f.dir, 'scripts/line.ts'), 'export { version } from "line-helper";');
    const viewer = dirname(f.dist);
    const workspace = dirname(viewer);
    for (const [root, version] of [[viewer, '1.0.0'], [workspace, '2.0.0'], [f.dir, '3.0.0']]) {
      const pkg = join(root, 'node_modules', 'line-helper');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'line-helper', version, main: 'index.js' }));
      writeFileSync(join(pkg, 'index.js'), 'export const version = "' + version + '";');
      await f.run(true);
      const bundle = f.remote.get('p/scripts/line.js')!;
      const module = await import(/* @vite-ignore */ 'data:text/javascript;base64,' + bundle.toString('base64'));
      expect(module.version).toBe(version);
    }
  }, 30000);

  it('updates equal-size bytes after a helper-only edit, with and without building the viewer', async () => {
    const f = fixture();
    const outputs: Buffer[] = [];
    const entryTime = statSync(join(f.dir, 'scripts/line.ts')).mtimeMs;
    for (const reuse of [false, true]) {
      f.change(reuse ? 66 : 65);
      const before = f.snapshot(false);
      f.runBuild.mockClear();
      await f.run(reuse);
      expect(f.runBuild).toHaveBeenCalledTimes(reuse ? 0 : 1);
      expect(f.snapshot(false)).toEqual(before);
      const published = JSON.parse(readFileSync(join(f.dir, 'project.json'), 'utf8'));
      expect(published.extra).toBe('preserved');
      expect(published.lastPublished).toBeTruthy();
      expect(published.provenance.lastPublishedBy['bunny-private']).toMatchObject({ at: published.lastPublished, code: published.code });
      expect(collectLocalFiles(f.dist).map(file => file.rel)).toEqual(['index.html']);
      expect(statSync(join(f.dir, 'scripts/line.ts')).mtimeMs).toBe(entryTime);
      const bytes = f.remote.get('p/scripts/line.js')!;
      outputs.push(bytes);
      const module = await import(/* @vite-ignore */ `data:text/javascript;base64,${bytes.toString('base64')}`);
      expect(module.value).toBe(reuse ? 'B' : 'A');
      expect([...f.remote.keys()].some(path => /\.(?:tsx?|mts|cts|map)$/i.test(path))).toBe(false);
      expect(JSON.parse(f.remote.get('p/project.json')!.toString()).extra).toBe('preserved');
      expect(f.copies.some(path => existsSync(path))).toBe(false);
    }
    expect(outputs[0].length).toBe(outputs[1].length);
    expect(outputs[0]).not.toEqual(outputs[1]);
  });

  it.each(['syntax', 'escape', 'ignore', 'missing', 'changed', 'manifest', 'inline', 'external', 'unresolved', 'link'])(
    'aborts before remote changes for %s and cleans both copies', async failure => {
      const f = fixture();
      const entry = join(f.dir, 'scripts/line.ts');
      if (failure === 'syntax') writeFileSync(entry, 'export const x = ;');
      if (failure === 'escape') {
        writeFileSync(join(f.dist, 'outside.ts'), 'export const value = true;');
        writeFileSync(entry, `export { value } from ${JSON.stringify(join(f.dist, 'outside.ts'))};`);
      }
      if (failure === 'ignore') writeFileSync(join(f.dir, '.rvprojectignore'), '*.js');
      if (failure === 'unresolved') writeFileSync(entry, 'export { x } from "./absent";');
      if (failure === 'inline' || failure === 'external') {
        f.bind('scripts/line.js');
        writeFileSync(join(f.dir, 'scripts/line.js'), 'export const value = 1;\n//# sourceMappingURL='
          + (failure === 'inline' ? 'data:application/json;base64,e30=' : 'line.js.map'));
      }
      const before = f.snapshot();
      let staging = '', copy = '';
      await expect(f.run(false, { stageHostedProject: async options => {
        copy = options.projectDir;
        staging = await stageHostedProject(options);
        const output = join(staging, 'p/scripts/line.js');
        if (failure === 'missing') rmSync(output);
        if (failure === 'changed') writeFileSync(output, 'stale');
        if (failure === 'manifest') writeFileSync(join(staging, 'p/project.json'), '{"documents":[]}');
        if (failure === 'link') {
          const scripts = join(staging, 'p/scripts');
          renameSync(scripts, join(staging, 'elsewhere'));
          symlinkSync(join(staging, 'elsewhere'), scripts, 'junction');
        }
        return staging;
      } })).rejects.toThrow(/Line.*lineModel.*scripts\/line.*p\/scripts\/line.js/);
      expect(f.snapshot()).toEqual(before);
      if (staging) expect(existsSync(staging)).toBe(false);
      if (copy) expect(existsSync(copy)).toBe(false);
      f.untouched();
    });

  it.each(['skipped', 'incomplete', 'current', 'missing output', 'empty output'])('rejects %s compiler results', async failure => {
    const f = fixture();
    const before = f.snapshot();
    await expect(f.run(true, { compileProjectDir: async (copy, options) => {
      expect(options?.force).toBe(true);
      expect(copy).not.toBe(f.dir);
      const out = 'scripts/line.js';
      expect(existsSync(join(copy, out))).toBe(false);
      if (failure === 'empty output') writeFileSync(join(copy, out), '');
      return { status: failure === 'skipped' ? 'skipped' : 'ok',
        results: ['skipped', 'incomplete'].includes(failure) ? [] :
          [{ ref: 'scripts/line.ts', out, status: failure === 'current' ? 'current' : 'built' }] };
    } })).rejects.toThrow(/Line.*lineModel.*scripts\/line/);
    f.untouched();
    expect(f.snapshot()).toEqual(before);
  });
});

describe('the delivered publish path stays out of internal tooling', () => {
  const FORBIDDEN = ['_workspace-lib.mjs', '_rv-customers.mjs', 'bunny-deploy.mjs', 'rv-demo-smoke.mjs', 'rv-publish-lock.mjs'];
  const SPECIFIER = /\b(?:from|import)\s*\(?\s*['"](\.\.?\/[^'"]+)['"]/g;

  function closure(entry: string): string[] {
    const seen = new Set<string>();
    const queue = [entry];
    while (queue.length) {
      const rel = queue.shift()!;
      if (seen.has(rel)) continue;
      seen.add(rel);
      const source = readFileSync(join(SCRIPTS, rel), 'utf8');
      for (const match of source.matchAll(SPECIFIER)) {
        queue.push(posix.normalize(posix.join(posix.dirname(rel), match[1])));
      }
    }
    return [...seen];
  }

  it('imports neither the customer register nor the delivery machinery', () => {
    const files = closure('publish-project.mjs');
    expect(files).toContain('_bunny-lib.mjs'); // the staging + client contract IS shared
    for (const forbidden of FORBIDDEN) {
      expect(files, `${forbidden} must not be reachable from the delivered publish path`)
        .not.toContain(forbidden);
    }
  });

  it('every file it does import is staged into the workspace', () => {
    const lib = readFileSync(join(SCRIPTS, '_workspace-lib.mjs'), 'utf8');
    const listed = lib.slice(lib.indexOf('const CORE_SCRIPT_FILES = ['), lib.indexOf('];', lib.indexOf('const CORE_SCRIPT_FILES = [')));
    for (const rel of DEPLOY_DOCUMENT_SCRIPT_FILES) expect(listed).toContain(`'${rel.slice('scripts/'.length)}'`);
    for (const rel of closure('publish-project.mjs')) {
      // plan-778: a `scripts → src` edge (the shared library-trim core) is delivered with
      // src/, which the staging copies wholesale — it is never a CORE_SCRIPT_FILES entry.
      // It must exist, and the 'scripts → src edges' test in bunny-deploy.node pins it as
      // self-contained.
      if (rel.startsWith('../src/')) {
        expect(existsSync(join(SCRIPTS, rel)), `${rel} is imported by the publish path but missing`).toBe(true);
        continue;
      }
      expect(listed, `${rel} is imported by the publish path but not in CORE_SCRIPT_FILES`)
        .toContain(`'${rel}'`);
    }
  });
});

describe.runIf(existsSync(resolve(SCRIPTS, '../../realvirtual-WebViewer-Private~/src')))('one-time local partner initialization', () => {
  function fresh(bom = '', newline = '') {
    const projects = fixtureProjects(['Line']);
    const dir = join(projects, 'Line');
    const file = join(dir, 'project.json');
    const original = { ...newProject('My Line'), extra: [true, { future: 'value' }], future: { nested: { n: 1 } } };
    writeFileSync(file, bom + JSON.stringify(original) + newline);
    const runBuild = vi.fn(() => { throw new Error('unexpected build'); });
    const run = (beforeCommit?: () => void) => main(['--init', '--project', 'My Line'], {
      env: { PROJECTS_DIR: projects }, root: dirname(projects), beforeCommit, runBuild,
    });
    return { dir, file, run, original, runBuild };
  }

  it.each([['', ''], ['\uFEFF', ''], ['', '\n'], ['\uFEFF', '\r\n']])('preserves BOM %j, trailing newline %j and foreign fields', async (bom, newline) => {
    const { file, dir, run, original, runBuild } = fresh(bom, newline);
    const before = readFileSync(file);
    const hook = vi.fn(() => {
      expect(readFileSync(file)).toEqual(before);
      expect(readdirSync(dir).filter(name => name.endsWith('.tmp'))).toHaveLength(1);
    });
    await run(hook);
    expect(hook).toHaveBeenCalledOnce();
    const saved = readFileSync(file, 'utf8');
    expect(saved.startsWith('\uFEFF')).toBe(Boolean(bom));
    expect(saved.slice(saved.lastIndexOf('}') + 1)).toBe(newline);
    expect(JSON.parse(saved.replace(/^\uFEFF/, ''))).toEqual({ ...original, kind: 'customer', code: expect.stringMatching(/^[a-f0-9]{32}$/) });
    const time = statSync(file).mtimeMs;
    await expect(run(hook)).rejects.toThrow(/already/);
    expect(statSync(file).mtimeMs).toBe(time);
    expect(readFileSync(file, 'utf8')).toBe(saved);
    expect(readdirSync(dir)).toEqual(['project.json']);
    expect(hook).toHaveBeenCalledOnce();
    expect(runBuild).not.toHaveBeenCalled();
  });

  it.each(['format', 'content', 'missing'])('aborts on a concurrent %s change and cleans the temporary file', async mode => {
    const { file, run, original, dir } = fresh();
    const changed = mode === 'format' ? JSON.stringify(original, null, 2) : JSON.stringify({ ...original, future: 'changed' });
    await expect(run(() => mode === 'missing' ? rmSync(file) : writeFileSync(file, changed))).rejects.toThrow(/revision|ENOENT/);
    expect(readdirSync(dir)).toEqual(mode === 'missing' ? [] : ['project.json']);
    if (mode !== 'missing') expect(readFileSync(file, 'utf8')).toBe(changed);
  });

  it.each([{ kind: 'library' }, { kind: 'demo' }, { kind: 'internal' }, { kind: 'examples' }, { code: 'abc' },
    { code: 'A'.repeat(32) }, { code: null }, { kind: 'customer', code: 'festo' }])('refuses existing or conflicting identity %j', async identity => {
    const { file, run, original } = fresh();
    const bytes = JSON.stringify({ ...original, ...identity });
    writeFileSync(file, bytes);
    await expect(run()).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe(bytes);
  });

  it('leaves a Unity export untouched and permits a later simulated publish', async () => {
    const { file, run, original, dir } = fresh();
    const code = 'a'.repeat(32);
    const bytes = JSON.stringify({ ...original, code });
    writeFileSync(file, bytes);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await run();
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    expect(warn).toHaveBeenCalledOnce();
    const root = dirname(dirname(dir));
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'dist/index.html'), '<html><head></head></html>');
    const putFile = vi.fn(async () => {});
    await main(['--project', 'Line', '--no-build'], { root,
      env: { PROJECTS_DIR: dirname(dir), BUNNY_STORAGE_ZONE: 'fixture', BUNNY_STORAGE_KEY: 'test' },
      client: { listRecursive: async () => [], getFileIfExists: async () => null, putFile, purge: async () => true, deleteFile: vi.fn() },
      fetchImpl: async () => { throw new Error('unexpected fetch'); },
    });
    expect(putFile).toHaveBeenCalledWith(expect.anything(), code + '/p/project.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('kind');
  });
});
