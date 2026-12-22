// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

//! plan-2331 sections 9.1 / 9.2: tracked, explicitly marked, self-contained demo projects.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DEMO_CODE_RE, DEMO_CONTROL_FILES, DEMO_COPY_EXTENSIONS, DEMO_MANAGED_TOP_LEVEL,
  DEMO_PROJECTS_LIST_FILE, DEMO_PROJECTS_PREFIX, demoProjectsReportLines,
  demoUploadRank, isDemoProjectManifestRel, planDemoProjects, stageDemoProjects,
  type DemoProjectsGit,
} from '../scripts/_demo-projects.mjs';
import { glbWithNodeExtras } from './fixtures/library-trim/library-trim-fixture';

const MODEL = 'models/cell.glb';
const GLB = glbWithNodeExtras([{}]);
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

function put(root: string, rel: string, bytes: string | Uint8Array): void {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, bytes);
}

//! Include links in the listing, but never traverse them, like git ls-files.
function fileRels(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = `${prefix}${entry.name}`;
      if (entry.isDirectory()) walk(join(dir, entry.name), `${rel}/`);
      else out.push(rel);
    }
  };
  walk(root, '');
  return out.sort();
}

describe('demo project planning and staging (plan-2331 9.1 / 9.2)', () => {
  let work: string;
  let privateRoot: string;
  let dist: string;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rv-demo-projects-'));
    privateRoot = join(work, 'private');
    dist = join(work, 'dist');
    mkdirSync(privateRoot);
  });
  afterEach(() => { rmSync(work, { recursive: true, force: true }); });

  function makeProject(folder = 'sample-cell', overrides: Record<string, unknown> = {}): string {
    const root = join(privateRoot, 'projects', folder);
    put(root, 'project.json', JSON.stringify({
      schemaVersion: 2, id: `prj_${folder}`, code: folder, name: 'Sample project',
      distribution: { demo: true }, libraries: [],
      documents: [{ id: 'doc_cell', name: 'Sample cell', path: MODEL }],
      settings: { start: { document: 'doc_cell', mode: 'hmi' } },
      unknownField: { preserved: true },
      ...overrides,
    }, null, 2));
    put(root, MODEL, GLB);
    return root;
  }

  //! Snapshot the fixture as the index; subsequent additions are untracked unless explicitly included.
  function fakeGit({ dirty = '', status = 0, untracked = [] as string[] } = {}): DemoProjectsGit {
    const tracked = fileRels(privateRoot).filter((rel) => !untracked.includes(rel));
    return (args, cwd) => {
      expect(cwd).toBe(privateRoot);
      const projectRel = args[args.length - 1];
      if (args[0] === 'ls-files') {
        expect(args).toEqual(['ls-files', '-z', '--', projectRel]);
        return { status, stdout: tracked.filter((rel) => rel.startsWith(`${projectRel}/`)).map((rel) => `${rel}\0`).join('') };
      }
      expect(args).toEqual(['status', '--porcelain', '--untracked-files=no', '--', projectRel]);
      return { status, stdout: dirty };
    };
  }

  function plan(git = fakeGit()) { return planDemoProjects(privateRoot, { git }); }

  function rejectsBeforeList(action: () => unknown, message: RegExp): void {
    expect(action).toThrow(message);
    expect(existsSync(join(dist, DEMO_PROJECTS_LIST_FILE))).toBe(false);
  }

  it('exports the explicit copy policy and upload ordering helpers', () => {
    expect(DEMO_PROJECTS_PREFIX).toBe('projects');
    expect(DEMO_PROJECTS_LIST_FILE).toBe('demo-projects.json');
    expect(DEMO_CONTROL_FILES).toEqual(['.rvprojectignore']);
    expect(DEMO_MANAGED_TOP_LEVEL).toEqual(['projects']);
    expect([...DEMO_COPY_EXTENSIONS]).toEqual([
      'glb', 'gltf', 'bin', 'json', 'aasx', 'pdf', 'png', 'jpg', 'jpeg',
      'webp', 'svg', 'md', 'txt', 'obj', 'mtl', 'ktx2',
    ]);
    expect(DEMO_CODE_RE.source).toBe('^[a-z0-9][a-z0-9-]{1,62}$');
    for (const rel of ['projects/sample-cell/project.json', 'PROJECTS/SAMPLE-CELL/PROJECT.JSON']) {
      expect(isDemoProjectManifestRel(rel)).toBe(true);
      expect(demoUploadRank(rel)).toBe(1);
    }
    for (const rel of ['project.json', 'projects/project.json', 'projects/a/nested/project.json', 'projects/a/project.json.bak']) {
      expect(isDemoProjectManifestRel(rel)).toBe(false);
      expect(demoUploadRank(rel)).toBe(0);
    }
    expect(demoUploadRank('demo-projects.json')).toBe(2);
    expect(demoUploadRank('projects/sample-cell/models/cell.glb')).toBe(0);
  });

  it.each([
    { label: 'string true', distribution: { demo: 'true' } },
    { label: 'number one', distribution: { demo: 1 } },
    { label: 'string yes', distribution: { demo: 'yes' } },
    { label: 'nested object', distribution: { demo: { demo: 'yes' } } },
    { label: 'false', distribution: { demo: false } },
    { label: 'missing demo', distribution: {} },
    { label: 'missing distribution', distribution: undefined },
  ])('ignores $label and selects only boolean true', ({ distribution }) => {
    makeProject('sample-cell');
    const unmarked = makeProject('sample-line', { distribution, code: '../invalid', libraries: [{}] });
    mkdirSync(join(unmarked, 'plugins'));
    expect(plan().projects.map((p) => p.code)).toEqual(['sample-cell']);
  });

  it('silently skips missing or unparsable manifests, dot folders and nested projects', () => {
    mkdirSync(join(privateRoot, 'projects', 'sample-line'), { recursive: true });
    put(privateRoot, 'projects/sample-broken/project.json', '{');
    makeProject('.sample-hidden');
    makeProject('sample-parent/nested', { code: 'sample-nested' });
    makeProject();
    expect(plan().projects.map((p) => p.folder)).toEqual(['sample-cell']);
  });

  it('returns an empty plan without git when either root is absent', () => {
    const git: DemoProjectsGit = () => { throw new Error('git must not run'); };
    expect(planDemoProjects(join(work, 'absent'), { git }).projects).toEqual([]);
    expect(planDemoProjects(privateRoot, { git })).toEqual({ projects: [], privateRoot });
  });

  it.each([undefined, 42, '', 'a', '-sample', 'Sample-cell', 'sample_cell', '../sample', 'a'.repeat(64)])(
    'rejects invalid code %s with the folder named', (code) => {
      makeProject('sample-cell', { code });
      expect(() => plan()).toThrow(/sample-cell.*[Ii]nvalid.*code/);
    },
  );

  it('rejects duplicate codes among marked projects', () => {
    makeProject();
    makeProject('sample-line', { code: 'sample-cell' });
    expect(() => plan()).toThrow(/sample-line.*[Dd]uplicate.*sample-cell/);
  });

  it('rejects even an empty, untracked plugins/ folder', () => {
    const root = makeProject();
    mkdirSync(join(root, 'plugins'));
    expect(() => plan()).toThrow(/sample-cell.*plugins/);
  });

  it.each([null, {}])('rejects a library migration marker (%s) before libraries', (marker) => {
    makeProject('sample-cell', {
      'rv-project/library-project-migration': marker,
      libraries: [{ projectId: 'prj_sample_library' }],
    });
    expect(() => plan()).toThrow('Project is not self-contained: it carries the library migration marker rv-project/library-project-migration.');
  });

  it('rejects a subscribed library with no source', () => {
    makeProject('sample-cell', { libraries: [{ projectId: 'prj_sample_library' }] });
    expect(() => plan()).toThrow(/Library resolution failed/);
  });

  it.each([
    { label: 'empty', libraries: [] },
    { label: 'missing', libraries: undefined },
  ])('detects qualified references with $label libraries[]', ({ libraries }) => {
    const root = makeProject('sample-cell', { libraries });
    put(root, MODEL, glbWithNodeExtras([{
      AssetReference: { assetId: 'doc_part', providerId: 'library-projects', sourceId: 'prj_sample_library' },
    }]));
    expect(() => plan()).toThrow(/prj_sample_library/);
  });

  it('keeps references to the realvirtual library at app level', () => {
    const root = makeProject();
    put(root, MODEL, glbWithNodeExtras([{
      AssetReference: { assetId: 'doc_part', providerId: 'library-projects', sourceId: 'prj_realvirtual_library' },
    }]));
    put(root, 'libraries/prj_stale/project.json', JSON.stringify({ id: 'prj_stale', documents: [] }));
    // Projects-only staging does not supply or publish an app-library artifact.
    stageDemoProjects(dist, plan(), { appLibraryStaged: false });
    expect(existsSync(join(dist, 'projects/sample-cell/libraries'))).toBe(false);
    expect(readFileSync(join(dist, 'projects/sample-cell', MODEL))).toEqual(readFileSync(join(root, MODEL)));
  });

  it('formats library planner errors by their message', () => {
    const root = makeProject();
    put(root, MODEL, glbWithNodeExtras([{
      AssetReference: { assetId: 'missing_part', providerId: 'library-projects', sourceId: 'prj_missing_library' },
    }]));
    let message = '';
    try { plan(); } catch (error) { message = (error as Error).message; }
    expect(message).toContain('sample-cell');
    expect(message).toContain('prj_missing_library');
    expect(message).toContain(MODEL);
    expect(message).toContain('missing_part');
    expect(message).not.toContain('[object Object]');
  });

  it('rejects dirty tracked files', () => {
    makeProject();
    expect(() => plan(fakeGit({ dirty: ' M projects/sample-cell/models/cell.glb\n' }))).toThrow(/sample-cell.*dirty/);
  });

  it.each([1, 128, null])('rejects failing git status %s', (status) => {
    makeProject();
    const git: DemoProjectsGit = () => ({ status, stdout: '' });
    expect(() => plan(git)).toThrow(/sample-cell.*Git proof failed/);
  });

  it('rejects a dirty-check failure even after ls-files succeeds', () => {
    makeProject();
    const indexed = fakeGit();
    const git: DemoProjectsGit = (args, cwd) => args[0] === 'status'
      ? { status: 128, stdout: '' } : indexed(args, cwd);
    expect(() => plan(git)).toThrow(/sample-cell.*Git proof failed.*status/);
  });

  it('rejects missing git rather than falling back to a directory scan', () => {
    makeProject();
    expect(() => plan(() => { throw new Error('git ENOENT'); })).toThrow(/sample-cell.*git ENOENT/);
  });

  it('copies the tracked allowed set verbatim, respecting ignores, controls, secrets and backups', () => {
    const root = makeProject();
    const extras: Record<string, string> = {
      '.rvprojectignore': '# source models\n*.stp\n', 'cad/source.stp': 'CAD',
      'old.glb.bak': 'backup', '.thumbnails/doc_cell.webp': 'WEBP',
      'aasx/index.json': '{}', 'aasx/sample.aasx': 'AASX', 'docs/manual.pdf': 'PDF',
      'notes.txt': 'notes', '.trash/retired.glb': 'trash', 'secrets.local.json': '{}',
      '.contracts/private.md': 'private',
    };
    for (const [rel, bytes] of Object.entries(extras)) put(root, rel, bytes);
    const git = fakeGit();
    put(root, 'draft.glb', GLB);
    put(root, 'ignored.log', 'not tracked');
    const before = fileRels(root).map((rel) => [rel, readFileSync(join(root, rel)).toString('base64')]);
    const planned = plan(git);
    const project = planned.projects[0];
    expect(planned.privateRoot).toBe(privateRoot);
    expect(project.srcDir).toBe(root);
    expect(project.files).toEqual([
      '.thumbnails/doc_cell.webp', 'aasx/index.json', 'aasx/sample.aasx',
      'docs/manual.pdf', MODEL, 'notes.txt', 'project.json',
    ]);
    expect(project.ignoreRules.map((rule) => rule.source)).toEqual(['*.stp']);
    expect(project.denied).toEqual(expect.arrayContaining([
      { rel: 'cad/source.stp', reason: 'cad-source' },
      { rel: 'old.glb.bak', reason: 'denied-file' },
      { rel: '.trash/retired.glb', reason: 'denied-dir' },
      { rel: 'secrets.local.json', reason: 'secret' },
      { rel: '.contracts/private.md', reason: 'secret' },
    ]));
    expect(project.denied.some((d) => d.rel === '.rvprojectignore')).toBe(false);
    expect(project.startDocument).toBe(MODEL);
    expect(existsSync(dist)).toBe(false);
    const result = stageDemoProjects(dist, planned);
    const copy = join(dist, 'projects', 'sample-cell');
    expect(fileRels(copy)).toEqual(project.files);
    for (const rel of project.files) expect(readFileSync(join(copy, rel)).equals(readFileSync(join(root, rel))), rel).toBe(true);
    expect(fileRels(root).map((rel) => [rel, readFileSync(join(root, rel)).toString('base64')])).toEqual(before);
    expect(json(join(copy, 'project.json')).unknownField).toEqual({ preserved: true });
    expect(json(join(dist, 'demo-projects.json'))).toEqual({
      schemaVersion: 1,
      projects: [{ code: 'sample-cell', name: 'Sample project', href: 'projects/sample-cell/', thumbnail: 'projects/sample-cell/.thumbnails/doc_cell.webp' }],
    });
    expect(result.list).toEqual(json(join(dist, 'demo-projects.json')));
    expect(result.projects).toEqual(result.list.projects);
    expect(readFileSync(join(dist, 'demo-projects.json'), 'utf8')).toBe(`${JSON.stringify(result.list, null, 2)}\n`);
  });

  it('uses real git to exclude untracked and ignored files and reject a tracked modification', () => {
    const root = makeProject();
    const runGit = (args: string[]) => {
      const result = spawnSync('git', ['-C', privateRoot, ...args], { encoding: 'utf8' });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
    };
    runGit(['init', '--quiet']);
    put(privateRoot, '.gitignore', 'projects/sample-cell/ignored.glb\n');
    runGit(['-c', 'core.autocrlf=false', 'add', '--', '.']);
    runGit(['-c', 'user.name=Sample Author', '-c', 'user.email=sample@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Sample fixture']);
    put(root, 'draft.glb', GLB);
    put(root, 'ignored.glb', GLB);
    const planned = planDemoProjects(privateRoot);
    expect(planned.projects[0].files).toEqual([MODEL, 'project.json']);
    stageDemoProjects(dist, planned);
    expect(fileRels(join(dist, 'projects', 'sample-cell'))).toEqual([MODEL, 'project.json']);
    put(root, MODEL, glbWithNodeExtras([{ label: 'modified' }]));
    expect(() => planDemoProjects(privateRoot)).toThrow(/sample-cell.*dirty/);
  });

  it('rejects a real non-repository instead of treating it as clean', () => {
    makeProject();
    expect(() => planDemoProjects(privateRoot)).toThrow(/sample-cell.*Git proof failed/);
  });

  it('accepts all allowlisted extensions, including uppercase and Unicode filenames', () => {
    const root = makeProject();
    for (const ext of DEMO_COPY_EXTENSIONS) put(root, `extras/sample.${ext}`, 'bytes');
    put(root, 'extras/SAMPLE.PDF', 'PDF');
    put(root, 'docs/sample space-ü.pdf', 'PDF');
    const planned = plan();
    stageDemoProjects(dist, planned);
    expect(fileRels(join(dist, 'projects', 'sample-cell'))).toEqual(planned.projects[0].files);
  });

  it.each(['README', 'config.rvprojectignore', 'nested/.rvprojectignore', 'drawing.stp', 'debug.log', 'script.wasm'])(
    'rejects non-allowlisted %s; only the named top-level control is exempt', (rel) => {
      put(makeProject(), rel, 'bytes');
      expect(() => plan()).toThrow(/sample-cell.*Allowed: glb, gltf/);
    },
  );

  it.each(['js', 'mjs', 'cjs', 'css', 'html', 'htm', 'map', 'ts', 'tsx', 'mts', 'cts'])(
    'rejects source-like .%s including the hosted deny-list extensions', (ext) => {
      const sourceMap = Buffer.from(JSON.stringify({ version: 3, sourcesContent: ['const privateValue = 1;'] })).toString('base64');
      put(makeProject(), `support.${ext}`, `console.log(1);\n//# sourceMappingURL=data:application/json;base64,${sourceMap}`);
      expect(() => plan()).toThrow(new RegExp(`sample-cell.*support\\.${ext}`));
    },
  );

  it('allows an explicitly ignored JavaScript file, without copying it', () => {
    const root = makeProject();
    put(root, '.rvprojectignore', 'support.js\n');
    put(root, 'support.js', 'source');
    const planned = plan();
    expect(planned.projects[0].denied).toContainEqual({ rel: 'support.js', reason: 'ignore:support.js' });
    stageDemoProjects(dist, planned);
    expect(existsSync(join(dist, 'projects', 'sample-cell', 'support.js'))).toBe(false);
  });

  it('rejects an LFS pointer even when it is an otherwise allowed GLB', () => {
    put(makeProject(), MODEL, 'version https://git-lfs.github.com/spec/v1\noid sha256:123\nsize 42\n');
    expect(() => plan()).toThrow(/sample-cell.*cell\.glb.*LFS pointer/);
  });

  it('rejects a tracked missing file', () => {
    const root = makeProject();
    put(root, 'notes.txt', 'notes');
    const git = fakeGit();
    rmSync(join(root, 'notes.txt'));
    expect(() => plan(git)).toThrow(/sample-cell.*notes\.txt.*missing/);
  });

  it.each(['project.json', MODEL, 'models/extra.glb'])('validates the copy after ignoring %s, before writing the list', (rel) => {
    const root = makeProject('sample-cell', {
      documents: [{ id: 'doc_cell', name: 'Sample cell', path: MODEL }, { id: 'doc_extra', path: 'models/extra.glb' }],
    });
    put(root, 'models/extra.glb', GLB);
    put(root, '.rvprojectignore', `${rel}\n`);
    const planned = plan();
    expect(planned.projects[0].files).not.toContain(rel);
    rejectsBeforeList(() => stageDemoProjects(dist, planned), /sample-cell.*missing/);
  });

  it('validates a legacy defaultModel outside documents[] after filtering it out', () => {
    const root = makeProject('sample-cell', { settings: { defaultModel: 'models/start.glb' } });
    put(root, 'models/start.glb', GLB);
    put(root, '.rvprojectignore', 'models/start.glb\n');
    rejectsBeforeList(() => stageDemoProjects(dist, plan()), /sample-cell.*start document.*defaultModel/);
  });

  it('requires a declared start id to resolve even when defaultModel exists', () => {
    makeProject('sample-cell', { settings: { start: { document: 'doc_missing' }, defaultModel: MODEL } });
    rejectsBeforeList(() => stageDemoProjects(dist, plan()), /sample-cell.*start document.*doc_missing/);
  });

  it('does not interpret a settings.start.document path as a document id', () => {
    makeProject('sample-cell', { settings: { start: { document: MODEL } } });
    rejectsBeforeList(() => stageDemoProjects(dist, plan()), /sample-cell.*start document/);
  });

  it('requires non-empty documents in the copied manifest', () => {
    makeProject('sample-cell', { documents: [], settings: {} });
    rejectsBeforeList(() => stageDemoProjects(dist, plan()), /sample-cell.*no documents/);
  });

  it('rejects a copied manifest that became invalid after planning', () => {
    const root = makeProject();
    const planned = plan();
    put(root, 'project.json', '{');
    rejectsBeforeList(() => stageDemoProjects(dist, planned), /sample-cell.*project\.json is invalid/);
  });

  it('validates every project before publishing any list', () => {
    makeProject();
    const root = makeProject('sample-line');
    put(root, '.rvprojectignore', 'project.json\n');
    rejectsBeforeList(() => stageDemoProjects(dist, plan()), /sample-line.*project\.json/);
  });

  it('skips symlinks and rejects a copied document whose bytes were a symlink', (context) => {
    const root = makeProject();
    put(work, 'outside.glb', GLB);
    try { symlinkSync(join(work, 'outside.glb'), join(root, 'link.glb'), 'file'); }
    catch { context.skip(); return; }
    const planned = plan();
    expect(planned.projects[0].symlinks).toEqual(['link.glb']);
    expect(planned.projects[0].files).not.toContain('link.glb');
    stageDemoProjects(dist, planned);
    expect(existsSync(join(dist, 'projects', 'sample-cell', 'link.glb'))).toBe(false);
    const manifest = json(join(root, 'project.json'));
    manifest.documents.push({ id: 'doc_link', path: 'link.glb' });
    put(root, 'project.json', JSON.stringify(manifest));
    const secondDist = join(work, 'dist-link');
    expect(() => stageDemoProjects(secondDist, plan())).toThrow(/sample-cell.*link\.glb/);
    expect(existsSync(join(secondDist, 'demo-projects.json'))).toBe(false);
  });

  it('never writes through a pre-existing destination directory symlink', (context) => {
    makeProject();
    mkdirSync(dist);
    const outside = join(work, 'outside');
    mkdirSync(outside);
    try { symlinkSync(outside, join(dist, 'projects'), process.platform === 'win32' ? 'junction' : 'dir'); }
    catch { context.skip(); return; }
    rejectsBeforeList(() => stageDemoProjects(dist, plan()), /sample-cell.*symlink/);
    expect(fileRels(outside)).toEqual([]);
  });

  it('rejects traversal in a supplied plan without writing outside dist', () => {
    makeProject();
    const planned = plan();
    planned.projects[0].files.push('../../outside.txt');
    rejectsBeforeList(() => stageDemoProjects(dist, planned), /sample-cell.*[Ii]nvalid project-relative path/);
    expect(existsSync(join(work, 'outside.txt'))).toBe(false);
  });

  it('names a nameless project after its defaultModel row, takes its PNG thumbnail, and leaves a legacy manifest alone', () => {
    const root = makeProject('sample-cell', {
      name: undefined, documents: undefined, models: [{ id: 'doc_legacy', path: MODEL, name: 'Legacy cell' }],
      settings: { defaultModel: MODEL },
    });
    put(root, '.thumbnails/doc_legacy.png', 'PNG');
    const before = readFileSync(join(root, 'project.json'));
    const planned = plan();
    expect(planned.projects[0].startDocument).toBe(MODEL);
    expect(stageDemoProjects(dist, planned).projects).toEqual([{
      code: 'sample-cell', name: 'Legacy cell', href: 'projects/sample-cell/',
      thumbnail: 'projects/sample-cell/.thumbnails/doc_legacy.png',
    }]);
    expect(readFileSync(join(dist, 'projects', 'sample-cell', 'project.json')).equals(before)).toBe(true);
  });

  it('sorts the list by code, names each entry after its project and omits unavailable thumbnails', () => {
    makeProject('sample-cell', { code: 'zz-sample', settings: {} });
    const root = makeProject('sample-line', { code: 'aa-sample', settings: {} });
    put(root, '.thumbnails/doc_cell.png', 'not a start thumbnail');
    const result = stageDemoProjects(dist, plan());
    expect(result.projects).toEqual([
      { code: 'aa-sample', name: 'Sample project', href: 'projects/aa-sample/' },
      { code: 'zz-sample', name: 'Sample project', href: 'projects/zz-sample/' },
    ]);
  });

  it('prefers a copied WEBP thumbnail and falls back to PNG when WEBP is ignored', () => {
    const root = makeProject();
    put(root, '.thumbnails/doc_cell.webp', 'WEBP');
    put(root, '.thumbnails/doc_cell.png', 'PNG');
    expect(plan().projects[0].thumbnail).toBe('.thumbnails/doc_cell.webp');
    put(root, '.rvprojectignore', '*.webp\n');
    expect(plan().projects[0].thumbnail).toBe('.thumbnails/doc_cell.png');
    put(root, '.rvprojectignore', '.thumbnails/\n');
    expect(plan().projects[0].thumbnail).toBeUndefined();
  });

  it('writes an empty list, creates no projects directory and preserves existing dist bytes', () => {
    makeProject('sample-cell', { distribution: { demo: false } });
    put(dist, 'index.html', '<html>sample</html>');
    put(dist, 'assets/app.js', 'sample runtime');
    const before = fileRels(dist).map((rel) => [rel, readFileSync(join(dist, rel)).toString('base64')]);
    const result = stageDemoProjects(dist, plan());
    expect(result).toEqual({ projects: [], list: { schemaVersion: 1, projects: [] } });
    expect(existsSync(join(dist, 'projects'))).toBe(false);
    expect(fileRels(dist).filter((rel) => rel !== 'demo-projects.json').map((rel) => [rel, readFileSync(join(dist, rel)).toString('base64')])).toEqual(before);
    expect(json(join(dist, 'demo-projects.json'))).toEqual(result.list);
    // An existing non-empty discovery list must also be replaced on the next empty deploy.
    put(dist, 'demo-projects.json', JSON.stringify({ schemaVersion: 1, projects: [{ code: 'sample-old' }] }));
    stageDemoProjects(dist, plan());
    expect(json(join(dist, 'demo-projects.json')).projects).toEqual([]);
  });

  //! plan-2331 B10': the demo folder's devOnly rule runs on every staged project root.
  it('prunes exactly the devOnly row, its file and its preview from the copy; F4a sees the pruned set', () => {
    const root = makeProject('sample-cell', {
      documents: [
        { id: 'doc_cell', name: 'Sample cell', path: MODEL },
        { id: 'doc_variant', name: 'Sample variant', path: 'models/variant.glb', devOnly: true,
          thumbnail: '.thumbnails/doc_variant.1a2b3c4d.webp' },
      ],
    });
    put(root, 'models/variant.glb', GLB);
    put(root, '.thumbnails/doc_variant.1a2b3c4d.webp', 'preview');
    put(root, '.thumbnails/doc_variant.png', 'preview');
    put(root, '.thumbnails/doc_cell.png', 'preview');
    const planned = plan();
    expect(planned.projects[0].devOnly).toEqual(['models/variant.glb']);
    expect(planned.projects[0].files).toContain('models/variant.glb');
    expect(demoProjectsReportLines(planned).join('\n')).toContain('devOnly (pruned after copy): models/variant.glb');

    const result = stageDemoProjects(dist, planned);
    const dest = join(dist, 'projects', 'sample-cell');
    expect(fileRels(dest)).toEqual(['.thumbnails/doc_cell.png', MODEL, 'project.json']);
    const shipped = json(join(dest, 'project.json'));
    expect(shipped.documents).toEqual([{ id: 'doc_cell', name: 'Sample cell', path: MODEL }]);
    expect(shipped.unknownField).toEqual({ preserved: true });
    expect(shipped.distribution).toEqual({ demo: true });
    expect(readFileSync(join(dest, MODEL))).toEqual(readFileSync(join(root, MODEL)));
    expect(result.projects).toEqual([{
      code: 'sample-cell', name: 'Sample project', href: 'projects/sample-cell/',
      thumbnail: 'projects/sample-cell/.thumbnails/doc_cell.png',
    }]);
    // The source is never touched by the pruning.
    expect(existsSync(join(root, 'models/variant.glb'))).toBe(true);
    expect(json(join(root, 'project.json')).documents).toHaveLength(2);
  });

  it('a devOnly start document aborts the preflight and nothing is written', () => {
    makeProject('sample-cell', {
      documents: [{ id: 'doc_cell', name: 'Sample cell', path: MODEL, devOnly: true }],
    });
    rejectsBeforeList(() => stageDemoProjects(dist, plan()), /start document .*devOnly/);
    expect(() => plan()).toThrow(/Demo project "sample-cell": The start document settings\.start\.document "doc_cell" is devOnly/);
    expect(existsSync(join(dist, 'projects'))).toBe(false);
  });

  it('a devOnly legacy defaultModel start aborts as well', () => {
    makeProject('sample-cell', {
      documents: [{ id: 'doc_cell', name: 'Sample cell', path: MODEL, devOnly: true }],
      settings: { defaultModel: MODEL },
    });
    expect(() => plan()).toThrow(/settings\.defaultModel "models\/cell\.glb" is devOnly/);
  });

  it('reports counts, total MB and at most 20 filenames without writing', () => {
    const root = makeProject();
    for (let i = 0; i < 23; i++) put(root, `notes/${String(i).padStart(2, '0')}.txt`, 'sample');
    put(root, 'old.bak', 'backup');
    const planned = plan();
    const project = planned.projects[0];
    const mb = (project.files.reduce((sum, rel) => sum + lstatSync(join(root, rel)).size, 0) / (1024 * 1024)).toFixed(2);
    const lines = demoProjectsReportLines(planned);
    expect(lines[0]).toContain('1 project');
    expect(lines[1]).toContain(`sample-cell (sample-cell): 25 files, ${mb} MB, 1 denied, 0 symlinks`);
    expect(lines.slice(2, -1)).toEqual(project.files.slice(0, 20).map((rel) => `    ${rel}`));
    expect(lines.at(-1)?.trim()).toBe('...');
    expect(existsSync(dist)).toBe(false);
    expect(demoProjectsReportLines({ privateRoot, projects: [] })).toEqual(['[demo-projects] 0 project(s)']);
  });
});
