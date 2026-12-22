// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @rv-requires-private: plan-2331 Phase 5 checks the actual bundled project delivery.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { planDemoProjects, stageDemoProjects, type DemoProjectsGit } from '../scripts/_demo-projects.mjs';
import { readGlbJsonFile } from '../scripts/lib/rv-library-trim.mjs';
import { collectAssetReferences } from '../src/core/project/rv-library-trim-core.mjs';
import { glbWithNodeExtras } from './fixtures/library-trim/library-trim-fixture';

const PRIVATE_ROOT = resolve(__dirname, '../..', 'realvirtual-WebViewer-Private~');
const V1 = 'LaserWeldingAssemblyStation.glb';
const V2 = 'LaserWeldingAssemblyStation-Motion.glb';
const V1_ID = 'doc_laserweldingassemblystation_1n66y05';
// plan-2709 P4a (Private 450a6286): V1 now carries authored Showcase metadata; gallery category virtual-commissioning (Thomas 11.12.).
const V1_SHA = '88bdeb71e2a4f6d5ad837d02dcb1ae0f0c3e9e5ce8c3c94f5a232643e0c32db3';

interface Manifest {
  id: string;
  settings: { start: { document: string } };
  documents: Array<{ id: string; path: string; devOnly?: boolean; thumbnail?: string }>;
}
const manifestAt = (root: string): Manifest => JSON.parse(readFileSync(join(root, 'project.json'), 'utf8'));
const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');

function fileRels(root: string, prefix = ''): string[] {
  return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap(entry => {
    const rel = `${prefix}${entry.name}`;
    return entry.isDirectory() ? fileRels(root, `${rel}/`) : [rel];
  }).sort();
}

// Use the real tracked copy set, while another session may be editing tracked files.
// Only status is doubled: an untracked or missing delivery file must still fail planning.
const cleanStatusGit: DemoProjectsGit = (args, cwd) => {
  expect(cwd).toBe(PRIVATE_ROOT);
  if (args[0] === 'status') {
    expect(args.slice(0, 4)).toEqual(['status', '--porcelain', '--untracked-files=no', '--']);
    return { status: 0, stdout: '' };
  }
  expect(args.slice(0, 3)).toEqual(['ls-files', '-z', '--']);
  const result = spawnSync('git', ['-C', cwd, '-c', 'core.quotepath=off', ...args], {
    encoding: 'utf8', maxBuffer: 128 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout };
};

it('stages real bundled projects with pinned V1, shipped V2 and project-relative previews (plan-2331)', () => {
  const work = mkdtempSync(join(tmpdir(), 'rv-real-demo-projects-'));
  try {
    // This suite pins real consumer bytes; library geometry is a small generated fixture.
    // The dedicated demo-projects-libraries suite verifies selection and provenance failures.
    const libraryId = 'prj_realvirtual_hosted_library';
    const library = join(work, 'library-source');
    mkdirSync(library);
    // The real socket stores this same-library tool by assetId only; the flat
    // collector below deliberately does not infer a source for bare ids.
    const referenced = new Set<string>(['grippers-schunk-egh80']);
    for (const entry of readdirSync(join(PRIVATE_ROOT, 'projects'), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const root = join(PRIVATE_ROOT, 'projects', entry.name);
      let manifest;
      try { manifest = JSON.parse(readFileSync(join(root, 'project.json'), 'utf8')); } catch { continue; }
      if (manifest.distribution?.demo !== true) continue;
      for (const row of manifest.documents ?? []) {
        if (row.devOnly === true || typeof row.path !== 'string') continue;
        for (const ref of collectAssetReferences(readGlbJsonFile(join(root, row.path)))) {
          if (ref.providerId === 'library-projects' && ref.sourceId === libraryId) referenced.add(ref.assetId);
        }
      }
    }
    const documents = [...referenced].sort().map((id, i) => ({ id, path: `part-${i}.glb` }));
    writeFileSync(join(library, 'project.json'), JSON.stringify({ schemaVersion: 2, id: libraryId, kind: 'library', libraries: [], documents }));
    for (const row of documents) writeFileSync(join(library, row.path), glbWithNodeExtras([{ nodeId: `fixture_${row.id}` }]));
    const git: DemoProjectsGit = (args, cwd) => {
      if (cwd !== library) return cleanStatusGit(args, cwd);
      if (args[0] === 'symbolic-ref') return { status: 0, stdout: 'main' };
      if (args[0] === 'status') return { status: 0, stdout: '' };
      if (args[0] === 'rev-parse') return { status: 0, stdout: 'a'.repeat(40) };
      expect(args).toEqual(['ls-files', '-z', '--', '.']);
      return { status: 0, stdout: fileRels(library).join('\0') + '\0' };
    };
    const plan = planDemoProjects(PRIVATE_ROOT, { git, librarySources: {
      libraries: { [libraryId]: library }, realvirtualLibraryDir: resolve(__dirname, '../public/library'),
    } });
    expect(plan.projects.map(project => project.code)).toEqual(expect.arrayContaining(['festo', 'laser-welding']));
    const laser = plan.projects.find(project => project.code === 'laser-welding')!;
    const festo = plan.projects.find(project => project.code === 'festo')!;
    expect(laser.startDocument).toBe(V1);
    expect(laser.files).toContain(V1);
    expect(laser.files).toContain(V2);
    expect(laser.devOnly).not.toContain(V2);
    expect(sha256(join(laser.srcDir, V1))).toBe(V1_SHA);
    const source = manifestAt(laser.srcDir);
    expect(source.id).toBe('prj_mt0v529k_mq9glv');
    expect(source.settings.start.document).toBe(V1_ID);
    const motion = source.documents.find(doc => doc.path === V2)!;
    expect(motion.devOnly).toBeUndefined();
    expect(festo.files.filter(rel => /(^|\/)\.plc\/|\.(plc|stp)$/i.test(rel))).toEqual([]);
    // The preview a save writes: hash-named webp (re-rendered by generate-library-thumbnails --project).
    expect(festo.thumbnail).toMatch(/^\.thumbnails\/doc_untitled_gnqvqp\.[0-9a-f]{8}\.webp$/);
    const festoPreview = festo.thumbnail!;
    // plan-2738 P4 (Thomas 16.12.): the pinball's one home is the Commercial-only Physics demo
    // project; its build sources stay internal and the raw table is devOnly.
    const physics = plan.projects.find(project => project.code === 'physics')!;
    expect(physics.name).toBe('Physics');
    expect(physics.startDocument).toBe('Pinball.glb');
    expect(physics.files).toEqual(expect.arrayContaining(['Pinball.glb', 'LICENSE.txt']));
    expect(physics.files.filter(rel => /^(blender|physics-spike|sounds-src|textures)\/|\.(mjs|py|mp3)$/.test(rel))).toEqual([]);
    expect(physics.devOnly).toEqual(['PinballTable.glb']);

    const dist = join(work, 'dist');
    // stageDemoProjects applies the deploy's B10' devOnly pruning BEFORE its F4a
    // validateCopy call and publishes the discovery list only after validation.
    // This fixture stages projects only; the app library ships in the separate build.
    const staged = stageDemoProjects(dist, plan, { appLibraryStaged: false });
    const laserRoot = join(dist, 'projects', 'laser-welding');
    const manifest = manifestAt(laserRoot);
    const uploadSet = fileRels(dist);
    expect(manifest.settings.start.document).toBe(V1_ID);
    expect(manifest.documents.find(doc => doc.id === V1_ID)?.path).toBe(V1);
    expect(sha256(join(laserRoot, V1))).toBe(V1_SHA);
    expect(manifest.documents.find(doc => doc.id === motion.id)?.path).toBe(V2);
    expect(uploadSet).toContain(`projects/laser-welding/${V1}`);
    expect(uploadSet).toContain(`projects/laser-welding/${V2}`);
    expect(existsSync(join(laserRoot, V2))).toBe(true);
    // The final copied rows still resolve after pruning, including the start row.
    for (const doc of manifest.documents) expect(existsSync(join(laserRoot, doc.path)), doc.path).toBe(true);
    expect(uploadSet.filter(rel => rel.startsWith('projects/festo/') && /(^|\/)\.plc\/|\.(plc|stp)$/i.test(rel))).toEqual([]);
    const festoEntry = staged.list.projects.find(project => project.code === 'festo')!;
    expect(festoEntry.thumbnail).toBe(`projects/festo/${festoPreview}`);
    expect(new URL(festoEntry.thumbnail!, 'https://deploy.test/demo/').pathname)
      .toBe(`/demo/projects/festo/${festoPreview}`);
    expect(uploadSet).toContain(festoEntry.thumbnail);
    expect(uploadSet).toContain('projects/physics/Pinball.glb');
    expect(uploadSet.filter(rel => rel.startsWith('projects/physics/') && /PinballTable\.glb$|\.(mjs|py|mp3)$/.test(rel))).toEqual([]);
    expect(manifestAt(join(dist, 'projects', 'physics')).documents.map(doc => doc.id)).toEqual(['doc_pinball_1rl21no']);
    const festoManifest = manifestAt(join(dist, 'projects', 'festo'));
    expect(festoManifest.documents.find(doc => doc.id === 'doc_untitled_gnqvqp')?.thumbnail)
      .toBe(festoPreview);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}, 30_000);
