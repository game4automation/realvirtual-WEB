// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { assertNotLink, copyTree, readJson, toPosix } from '../_rv-fs-utils.mjs';
import { isContainedPath, rowFiles } from '../../src/core/project/rv-library-trim-core.mjs';

export const DELIVERED_LIBRARY_CATEGORIES = Object.freeze(['PalletHandling', 'MobileRobots']);
// Approved demo publication only; never widen the customer category selection.
const DEMO_LIBRARY_DOCUMENTS = new Map([['robots-fanuccrx-10ia-l', 'Robots/FanucCRX-10iA-L.glb']]);

/** The effective app manifest that copyLibraryIntoCore delivers. No folder glob
 * can publish an extra Robots/Custom/scratch row. IDs and row metadata stay verbatim. */
export function deliveredAppLibraryManifest(coreRoot, { demo = false } = {}) {
  const manifestPath = join(coreRoot, 'public/library/project.json');
  if (!existsSync(manifestPath)) return null;
  const project = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const consumer = existsSync(join(coreRoot, 'src/plugins/layout-planner'));
  const documents = (Array.isArray(project.documents) ? project.documents : []).filter(row => {
    if (!consumer || !isContainedPath(row?.path)) return false;
    const path = row.path.replaceAll('\\', '/');
    return DELIVERED_LIBRARY_CATEGORIES.includes(path.split('/')[0]) && path.split('/').length === 2
      || demo && DEMO_LIBRARY_DOCUMENTS.get(row.id) === path;
  });
  return { ...project, documents };
}

export function demoAppLibraryFiles(manifest) {
  const files = new Set();
  for (const row of manifest?.documents ?? []) {
    if (DEMO_LIBRARY_DOCUMENTS.get(row.id) !== row.path) continue;
    for (const path of rowFiles(row)) {
      if (!isContainedPath(path) || !(path.startsWith('Robots/') || path.startsWith('.thumbnails/'))) {
        throw new Error(`Demo app library ${row.id} has an unpublished file path: ${path}`);
      }
      files.add(path);
    }
  }
  return [...files];
}

/** Check promised app answers against the effective staged manifest. Replanning
 * alone is insufficient: a same-id hosted row could hide an omitted app row. */
export function assertDemoAppLibrary(plan, libraryDir, manifest) {
  if (!plan.projects.some(project => project.libraryPlan?.appReferences?.length)) return;
  if (manifest === undefined) {
    const path = join(libraryDir, 'project.json');
    manifest = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  }
  for (const project of plan.projects) for (const ref of project.libraryPlan?.appReferences ?? []) {
    const label = `Demo project "${project.folder}" document "${ref.documentId}" (${ref.document}) asset "${ref.assetId}"`;
    const documents = Array.isArray(manifest?.documents) ? manifest.documents : [];
    const row = manifest?.id === 'prj_realvirtual_library' && documents.find(row => row?.id === ref.assetId);
    if (!row || ref.path && row.path !== ref.path) throw new Error(`${label}: promised app-library answer is omitted from the effective staged manifest.`);
    if (!isContainedPath(row.path)) throw new Error(`${label}: invalid app-library document path.`);
    for (const rel of rowFiles(row)) {
      if (!isContainedPath(rel)) throw new Error(`${label}: invalid app-library file path.`);
      let absolute = libraryDir;
      for (const part of ['', ...rel.split('/')]) {
        if (part) absolute = join(absolute, part);
        if (!existsSync(absolute) || lstatSync(absolute).isSymbolicLink()) throw new Error(`${label}: staged app-library file "${rel}" is missing or linked.`);
      }
      if (!lstatSync(absolute).isFile()) throw new Error(`${label}: staged app-library file "${rel}" is not a file.`);
    }
  }
}

const LIBRARY_ROOT = 'library';
const LIBRARY_PROJECT = `${LIBRARY_ROOT}/project.json`;
// The bundled library is only useful together with the layout planner. The planner lives in
// the AGPL core and is statically imported by src/main.ts, so it is part of every delivery
// today; keying off its presence keeps the coupling honest if that ever changes.
const LIBRARY_CONSUMER_DIR = 'src/plugins/layout-planner';

//! Copies the curated component library out of the core tree into the delivered
//! `realvirtual-web/public/library/`.
//!
//! The library is APP-LEVEL (plan-737): one copy per installation, beside the demo
//! project rather than inside it, because it is shared by every project a customer
//! ever makes and must not be duplicated — or drift — per project. The demo merely
//! SUBSCRIBES to it through the `libraries[]` of its own manifest.
//!
//! The library follows the layout planner: without the planner in the core there is nothing to
//! browse it with, so it is omitted (and its categories are still filtered to
//! {@link DELIVERED_LIBRARY_CATEGORIES} — `Custom/` and `imports/` are scratch).
//!
//! The demo MODEL half of this function is gone with plan-737 — the demo travels as a
//! whole project folder now ({@link copyDemoRealvirtualFolder}), so there is no loose
//! reference GLB to place and no "model is missing" guard to keep. What guards a
//! model-less delivery today is `assertManifestResolves()` over the delivered project.
export function copyLibraryIntoCore(coreRoot, coreOutput, { demo = false } = {}) {
  const projectDir = join(coreRoot, 'public');
  if (!existsSync(join(coreRoot, LIBRARY_CONSUMER_DIR))) return;
  const delivered = new Set();
  for (const category of DELIVERED_LIBRARY_CATEGORIES) {
    const source = join(projectDir, 'library', category);
    if (!existsSync(source)) continue;
    copyTree(source, join(coreOutput, 'public', 'library', category));
    for (const file of readdirSync(source, { withFileTypes: true })) {
      if (file.isFile()) delivered.add(`${LIBRARY_ROOT}/${category}/${file.name}`);
    }
  }
  if (demo) for (const rel of demoAppLibraryFiles(deliveredAppLibraryManifest(coreRoot, { demo }))) {
    const source = join(projectDir, LIBRARY_ROOT, rel);
    if (!existsSync(source) || !lstatSync(source).isFile()) throw new Error(`Demo app library file is missing: ${rel}`);
    let parent = join(projectDir, LIBRARY_ROOT);
    for (const part of ['', ...rel.split('/')]) {
      if (part) parent = join(parent, part);
      assertNotLink(parent);
    }
    const destination = join(coreOutput, 'public', LIBRARY_ROOT, rel);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination);
    delivered.add(`${LIBRARY_ROOT}/${rel}`);
  }
  writeDeliveredLibraryProject(projectDir, join(coreOutput, 'public'), delivered);
}

//! Writes the realvirtual library's `project.json` reduced to the delivered GLBs
//! (plan-778): the library is a PROJECT now (`prj_realvirtual_library`), and the
//! viewer finds it at the app-level `library/project.json` of every build. The
//! source manifest also lists internal and scratch categories; a row whose file is
//! not delivered would 404 and expose an internal asset name in the planner. Every other field (id, name, aliases, hashes,
//! thumbnails) is kept; the library itself is never trimmed per project (N2).
function writeDeliveredLibraryProject(projectDir, publicOutput, delivered) {
  const source = join(projectDir, LIBRARY_PROJECT);
  if (!existsSync(source)) return;
  const project = readJson(source);
  const documents = (Array.isArray(project.documents) ? project.documents : [])
    .filter((row) => delivered.has(`${LIBRARY_ROOT}/${toPosix(String(row?.path ?? ''))}`));
  if (documents.length === 0) return;
  const destination = join(publicOutput, LIBRARY_PROJECT);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, JSON.stringify({ ...project, documents }, null, 2) + '\n');
}
