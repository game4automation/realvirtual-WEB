// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import {
  closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, readdirSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { normalizePath, pruneDevOnlyDocuments } from './_bunny-lib.mjs';
import { hostedDeployDenyReason, readProjectIgnoreRules } from './_rv-guards.mjs';
import { withDerivedDocuments } from './_rv-manifest.mjs';
import { formatLibraryTrimErrors, isPublishedDemoProject, LIBRARY_PROJECT_MIGRATION_MARKER_KEY } from '../src/core/project/rv-library-trim-core.mjs';
import { assertProjectDistributable, planProjectLibraries, trimProjectLibraries } from './lib/rv-library-trim.mjs';
import { collectTrustedLibraryCode } from './lib/rv-trusted-library-code.mjs';
import { assertDemoAppLibrary } from './lib/rv-app-library-curation.mjs';

export const DEMO_PROJECTS_PREFIX = 'projects';
export const DEMO_PROJECTS_LIST_FILE = 'demo-projects.json';
export const DEMO_CODE_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
export const DEMO_COPY_EXTENSIONS = new Set([
  'glb', 'gltf', 'bin', 'json', 'aasx', 'pdf', 'png', 'jpg', 'jpeg',
  'webp', 'svg', 'md', 'txt', 'obj', 'mtl', 'ktx2',
]);
export const DEMO_CONTROL_FILES = ['.rvprojectignore'];
export const DEMO_MANAGED_TOP_LEVEL = ['projects'];

const SOURCE_LIKE_RE = /\.(?:js|mjs|cjs|css|html?|map|tsx?|mts|cts)$/i;
const LFS_HEADER = 'version https://git-lfs.github.com/spec/v1';

//! Git proof is mandatory, including on dry runs. NUL output preserves spaces and Unicode.
function defaultGit(args, cwd) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_') && key !== 'GIT_TERMINAL_PROMPT') delete env[key];
  const result = spawnSync('git', ['-C', cwd, '-c', 'core.quotepath=off', ...args], {
    encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, env, windowsHide: true,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout };
}

//! Reject absolute paths and traversal before touching either the source or destination.
function containedPath(root, rel) {
  if (typeof rel !== 'string' || !rel || isAbsolute(rel) || /^[a-z]:/i.test(rel)
      || rel.includes('\\') || rel.split('/').some((part) => part === '..' || part === '')) {
    throw new Error(`Invalid project-relative path "${rel}".`);
  }
  const abs = resolve(root, rel);
  const back = relative(resolve(root), abs);
  if (!back || back === '..' || back.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(back)) {
    throw new Error(`Path "${rel}" is outside its project root.`);
  }
  return abs;
}

//! lstat every component: neither a file link nor a linked parent may be followed.
function hasSymlink(root, rel) {
  let abs = resolve(root);
  for (const part of ['', ...rel.split('/')]) {
    if (part) abs = join(abs, part);
    try {
      if (lstatSync(abs).isSymbolicLink()) return true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return false;
}

function destinationPath(root, rel) {
  const abs = containedPath(root, rel);
  if (hasSymlink(root, rel)) throw new Error(`Destination "${rel}" contains a symlink.`);
  return abs;
}

function assertNotLfsPointer(abs, rel) {
  const fd = openSync(abs, 'r');
  try {
    const head = Buffer.alloc(64);
    const length = readSync(fd, head, 0, head.length, 0);
    if (head.toString('utf8', 0, length).startsWith(LFS_HEADER)) {
      throw new Error(`"${rel}" is a Git LFS pointer; fetch its content before publishing.`);
    }
  } finally {
    closeSync(fd);
  }
}

//! settings.start.document is an id; the legacy defaultModel is a project-relative path.
function startOf(manifest) {
  const documents = manifest.documents ?? [];
  const id = manifest.settings?.start?.document;
  if (id !== undefined && id !== null) {
    const row = documents.find((doc) => doc?.id === id);
    return { declared: true, row, path: row?.path, label: `settings.start.document "${id}"` };
  }
  const path = manifest.settings?.defaultModel;
  return {
    declared: path !== undefined && path !== null,
    row: documents.find((doc) => doc?.path === path), path,
    label: `settings.defaultModel "${path}"`,
  };
}

//! Same provenance requirements as Private library-publish, comparing LOCAL origin/main only.
//! Its verifier fetches unconditionally, so it cannot be used by this offline demo path.
function verifyDemoLibrarySource(folder, projectId, git) {
  const fail = (reason) => { throw new Error(`Library "${projectId}" source "${folder}": ${reason}`); };
  const proof = (args, reason) => {
    let result;
    try { result = git(args, folder); } catch { fail(reason); }
    if (!result || result.status !== 0 || typeof result.stdout !== 'string') fail(reason);
    return result.stdout.trim();
  };
  if (proof(['symbolic-ref', '--quiet', '--short', 'HEAD'], 'must be on branch main (detached HEAD is forbidden).') !== 'main') {
    fail('must be on branch main.');
  }
  if (proof(['status', '--porcelain=v1', '--untracked-files=all'], 'cannot inspect working tree.')) {
    fail('working tree must be clean, including untracked files.');
  }
  const head = proof(['rev-parse', '--verify', 'HEAD'], 'cannot read HEAD.');
  const upstream = proof(['rev-parse', '--verify', 'refs/remotes/origin/main'], 'local origin/main is missing (no fetch is performed).');
  if (!head || head !== upstream) fail('HEAD must equal local origin/main (no fetch is performed).');
}

//! Libraries are publishing copies, subject to the same file guards as the demo itself.
function validateDemoLibraries(plan, git) {
  if (plan.errors.length) throw new Error(`Library resolution failed:\n${formatLibraryTrimErrors(plan.errors)}`);
  for (const library of plan.libraries) {
    const folder = library.source.folder;
    verifyDemoLibrarySource(folder, library.projectId, git);
    const tracked = git(['ls-files', '-z', '--', '.'], folder);
    if (!tracked || tracked.status !== 0 || typeof tracked.stdout !== 'string') {
      throw new Error(`Library "${library.projectId}" source "${folder}": Git proof failed (ls-files).`);
    }
    const files = new Set(tracked.stdout.split('\0').filter(Boolean));
    const ignoreRules = readProjectIgnoreRules(folder);
    for (const rel of ['project.json', ...library.files]) {
      const label = `Library "${library.projectId}" source "${folder}": "${rel}"`;
      const abs = containedPath(folder, rel);
      if (hasSymlink(folder, rel)) throw new Error(`${label} contains a symlink.`);
      if (!existsSync(abs)) continue; // Optional, not-yet-generated thumbnails (shared trim policy).
      if (!lstatSync(abs).isFile()) throw new Error(`${label} is not a regular file.`);
      if (!files.has(rel)) throw new Error(`${label} is not tracked by Git.`);
      const reason = hostedDeployDenyReason(rel, { ignoreRules });
      if (reason !== null) throw new Error(`${label} cannot be published (${reason}).`);
      if (!DEMO_COPY_EXTENSIONS.has(extname(rel).slice(1).toLowerCase())) throw new Error(`${label} has a forbidden extension.`);
      assertNotLfsPointer(abs, label);
    }
  }
}

//! Write-free selection and preflight (plan-2331 F1-F4). Unmarked folders are not projects here.
export function planDemoProjects(privateRoot, { git = defaultGit, librarySources = {} } = {}) {
  const projects = [];
  const trustedLibraryCodeKeys = new Set();
  if (!privateRoot || !existsSync(privateRoot) || !existsSync(join(privateRoot, DEMO_PROJECTS_PREFIX))) {
    return { projects, privateRoot };
  }
  const codes = new Set();
  const entries = readdirSync(join(privateRoot, DEMO_PROJECTS_PREFIX), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const folder = entry.name;
    const srcDir = join(privateRoot, DEMO_PROJECTS_PREFIX, folder);
    let manifest;
    try { manifest = JSON.parse(readFileSync(join(srcDir, 'project.json'), 'utf8')); } catch { continue; }
    if (!isPublishedDemoProject(manifest)) continue;
    try {
      assertProjectDistributable(srcDir, librarySources, 'demo planning');
      const code = manifest.code;
      if (typeof code !== 'string' || !DEMO_CODE_RE.test(code)) throw new Error(`Invalid demo code "${code}".`);
      if (codes.has(code)) throw new Error(`Duplicate demo code "${code}".`);
      codes.add(code);
      if (existsSync(join(srcDir, 'plugins'))) throw new Error('A plugins/ folder cannot be published as a demo.');
      if (Object.hasOwn(manifest, LIBRARY_PROJECT_MIGRATION_MARKER_KEY)) {
        throw new Error(`Project is not self-contained: it carries the library migration marker ${LIBRARY_PROJECT_MIGRATION_MARKER_KEY}.`);
      }
      const projectRel = `${DEMO_PROJECTS_PREFIX}/${folder}`;
      const proof = (args) => {
        const result = git(args, privateRoot);
        if (!result || result.status !== 0 || typeof result.stdout !== 'string') {
          throw new Error(`Git proof failed (${args[0]}).`);
        }
        return result.stdout;
      };
      const tracked = proof(['ls-files', '-z', '--', projectRel]);
      if (proof(['status', '--porcelain', '--untracked-files=no', '--', projectRel]).trim()) {
        throw new Error('Project has dirty tracked files.');
      }
      const ignoreRules = readProjectIgnoreRules(srcDir);
      const files = [];
      const denied = [];
      const symlinks = [];
      const prefix = `${projectRel}/`;
      for (const trackedRel of [...new Set(tracked.split('\0').filter(Boolean))].sort()) {
        if (!trackedRel.startsWith(prefix)) throw new Error(`Git returned a path outside the project: "${trackedRel}".`);
        const rel = trackedRel.slice(prefix.length);
        // F2c: only these named top-level controls bypass the extension check.
        if (DEMO_CONTROL_FILES.includes(rel)) continue;
        const abs = containedPath(srcDir, rel);
        if (hasSymlink(srcDir, rel)) { symlinks.push(rel); continue; }
        let st;
        try { st = lstatSync(abs); } catch { throw new Error(`Tracked file "${rel}" is missing.`); }
        if (!st.isFile()) throw new Error(`Tracked path "${rel}" is not a regular file.`);
        const reason = hostedDeployDenyReason(rel, { ignoreRules });
        if (reason !== null) {
          if (!reason.startsWith('ignore:') && SOURCE_LIKE_RE.test(rel)) {
            throw new Error(`Source-like file "${rel}" cannot be published (${reason}).`);
          }
          denied.push({ rel, reason });
          continue;
        }
        if (!DEMO_COPY_EXTENSIONS.has(extname(rel).slice(1).toLowerCase())) {
          throw new Error(`File "${rel}" has a forbidden extension. Allowed: ${[...DEMO_COPY_EXTENSIONS].join(', ')}.`);
        }
        assertNotLfsPointer(abs, rel);
        files.push(rel);
      }
      const libraryPlan = planProjectLibraries(srcDir, librarySources, { excludeDevOnly: true });
      validateDemoLibraries(libraryPlan, git);
      for (const library of libraryPlan.libraries) collectTrustedLibraryCode(library, trustedLibraryCodeKeys, { git });
      // Pin the sources chosen by the shared resolver, including carried libraries/.
      const resolvedSources = {
        ...librarySources,
        libraries: { ...librarySources.libraries, ...Object.fromEntries(libraryPlan.libraries.map((library) => [library.projectId, library.source.folder])) },
        verifySourceFolder: (folder, id) => {
          verifyDemoLibrarySource(folder, id, git);
          librarySources.verifySourceFolder?.(folder, id);
        },
      };
      const derived = withDerivedDocuments(manifest);
      const start = startOf(derived);
      // B10': a devOnly document never ships, so it cannot be what the project opens on.
      if (start.row?.devOnly === true) {
        throw new Error(`The start document ${start.label} is devOnly and would be pruned from the public copy.`);
      }
      const devOnly = (derived.documents ?? [])
        .filter((doc) => doc?.devOnly === true && typeof doc.path === 'string').map((doc) => doc.path).sort();
      // The row's own pointer wins (plan-776: it may carry a content hash); the id-named file is the fallback.
      const pointed = typeof start.row?.thumbnail === 'string' ? normalizePath(start.row.thumbnail).replace(/^\.\//, '') : null;
      const thumbnail = start.row && (pointed && files.includes(pointed) ? pointed : ['webp', 'png']
        .map((ext) => `.thumbnails/${start.row.id}.${ext}`).find((rel) => files.includes(rel)));
      // The card shows the PROJECT, which may hold several demos; the start document names only a nameless one.
      const projectName = typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name : start.row?.name;
      projects.push({
        code, name: projectName, folder, srcDir,
        ignoreRules, files, denied, symlinks, devOnly, startDocument: start.path, thumbnail: thumbnail || undefined,
        libraryPlan, librarySources: resolvedSources, libraryGit: git,
      });
    } catch (error) {
      throw new Error(`Demo project "${folder}": ${error.message}`);
    }
  }
  return { projects, privateRoot, ...(trustedLibraryCodeKeys.size ? { trustedLibraryCodeKeys: [...trustedLibraryCodeKeys].sort() } : {}) };
}

//! The Private ref whose `distribution.demo` flags a `--demo` deploy must honour (2026-11-16).
export const DEMO_PROJECTS_REFERENCE_REF = 'origin/main';
const DEMO_FLAG_RE = /"demo"\s*:\s*true/;

function gitText(git, args, cwd) {
  try {
    const result = git(args, cwd);
    return result && result.status === 0 && typeof result.stdout === 'string' ? result.stdout : null;
  } catch { return null; }
}

function parseJson(text) {
  try { return typeof text === 'string' ? JSON.parse(text) : null; } catch { return null; }
}

function referenceManifests(git, ref, cwd, onError) {
  const fail = (message) => onError(new Error(`Demo projects: reference ${ref}: ${message}`));
  const listed = gitText(git, ['ls-tree', '--name-only', `${ref}:${DEMO_PROJECTS_PREFIX}`], cwd);
  if (listed === null) {
    fail(`cannot enumerate ${DEMO_PROJECTS_PREFIX} (git ls-tree failed).`);
    return [];
  }
  const manifests = [];
  for (const folder of listed.split('\n').map((s) => s.trim()).filter(Boolean).sort()) {
    const path = `${DEMO_PROJECTS_PREFIX}/${folder}/project.json`;
    const text = gitText(git, ['show', `${ref}:${path}`], cwd);
    if (text === null) {
      fail(`cannot read ${path} (git show failed).`);
      continue;
    }
    try { manifests.push({ folder, manifest: JSON.parse(text) }); }
    catch { fail(`invalid JSON in ${path}.`); }
  }
  return manifests;
}

//! Completeness guard of a `--demo` deploy (2026-11-16): every Private project flagged
//! `distribution.demo: true` must be in `plan`, or the deploy aborts naming the project and the
//! reason. "Flagged" means flagged on the reference ref (`origin/main`, override
//! `RV_DEMO_PROJECTS_REF`) OR carrying the flag in the checkout without being planned (an
//! unreadable project.json is skipped by planDemoProjects). Why: the 6.8.0 demo was deployed from a
//! release-trio Private branch cut before UR10e-Workcell got its flag, and the project was silently
//! absent from the demo. Escape hatches, both named in the error:
//! `RV_DEMO_PROJECTS_ALLOW_MISSING=<code|folder>,...` for a deliberate omission,
//! `RV_DEMO_PROJECTS_REF=none` to skip the reference comparison.
export function assertDemoProjectsComplete(plan, privateRoot, { git = defaultGit, env = process.env, referenceRef, releaseVersion } = {}) {
  const resolution = 'resolved as <web repo>/../realvirtual-WebViewer-Private~ (in a release trio: the trio sibling)';
  if (!privateRoot || !existsSync(join(privateRoot, DEMO_PROJECTS_PREFIX))) {
    throw new Error(`Demo projects: no Private projects folder at "${privateRoot ? join(privateRoot, DEMO_PROJECTS_PREFIX) : '(none)'}" `
      + `- wrong Private path (${resolution}). A --demo deploy without the Private repo would ship no demo:true project.`);
  }
  const allow = new Set(String(env.RV_DEMO_PROJECTS_ALLOW_MISSING ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  const ref = String(env.RV_DEMO_PROJECTS_REF ?? '').trim() || referenceRef || DEMO_PROJECTS_REFERENCE_REF;
  const planned = new Set(plan.projects.map((project) => project.folder));
  const head = (gitText(git, ['rev-parse', '--short', 'HEAD'], privateRoot) ?? '?').trim();
  const branch = (gitText(git, ['rev-parse', '--abbrev-ref', 'HEAD'], privateRoot) ?? '?').trim();
  const checkout = `Private checkout ${privateRoot} (branch ${branch}, HEAD ${head})`;
  const localText = (folder) => {
    try { return readFileSync(join(privateRoot, DEMO_PROJECTS_PREFIX, folder, 'project.json'), 'utf8'); } catch { return null; }
  };
  const missing = new Map();
  // 1. Flagged in the checkout but not planned.
  for (const entry of readdirSync(join(privateRoot, DEMO_PROJECTS_PREFIX), { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || planned.has(entry.name)) continue;
    const text = localText(entry.name);
    let manifest;
    let flagged = false;
    if (text !== null) {
      try { manifest = JSON.parse(text); flagged = isPublishedDemoProject(manifest); }
      catch { flagged = DEMO_FLAG_RE.test(text); }
    }
    if (flagged) {
      missing.set(entry.name, { code: manifest?.code ?? null,
        reason: `its project.json in the ${checkout} carries "demo": true but is not a valid published demo manifest (unreadable JSON, or the flag is not distribution.demo)` });
    }
  }
  // 2. Flagged on the reference ref but not planned from this checkout.
  if (ref !== 'none') {
    if (gitText(git, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], privateRoot) === null) {
      throw new Error(`Demo projects: the reference ref "${ref}" does not exist in the ${checkout} - cannot prove that every `
        + 'demo:true project is shipped. Fetch the Private repo, or set RV_DEMO_PROJECTS_REF=<ref> (=none skips the comparison).');
    }
    for (const { folder, manifest } of referenceManifests(git, ref, privateRoot, (error) => { throw error; })) {
      if (planned.has(folder) || missing.has(folder)) continue;
      if (!isPublishedDemoProject(manifest)) continue;
      const text = localText(folder);
      const reason = text === null
        ? `the folder is absent in the ${checkout} - wrong Private path, or a checkout older than the project`
        : !isPublishedDemoProject(parseJson(text))
          ? `the ${checkout} has the folder but not the flag - the checkout predates it (e.g. a release branch cut before the project was published); bring the project into that branch or deploy from a checkout that has it`
          : `the ${checkout} has it flagged, but the deploy plan does not contain it`;
      missing.set(folder, { code: typeof manifest.code === 'string' ? manifest.code : null, reason: `flagged distribution.demo: true on ${ref}, but ${reason}` });
    }
  }
  // In a trio, main-only demos block unless their omission is deliberately allowed.
  const notices = [];
  if (referenceRef && ref !== 'none' && ref !== DEMO_PROJECTS_REFERENCE_REF) {
    const main = DEMO_PROJECTS_REFERENCE_REF;
    for (const { folder, manifest } of referenceManifests(git, main, privateRoot,
      (error) => notices.push({ warning: error.message }))) {
      if (planned.has(folder) || missing.has(folder)) continue;
      if (!isPublishedDemoProject(manifest)) continue;
      const code = typeof manifest.code === 'string' ? manifest.code : null;
      if (allow.has(folder) || (code && allow.has(code))) {
        notices.push({ folder, code });
      }
      const sha = gitText(git, ['log', '-1', '--format=%H', main, '--', `${DEMO_PROJECTS_PREFIX}/${folder}/project.json`], privateRoot)?.trim() || '<sha>';
      const version = releaseVersion || referenceRef.replace(/^release\//, '');
      missing.set(folder, { code, reason: `flagged distribution.demo: true on ${main} but absent from the release deploy plan. `
        + `Bring it onto the release branch: node scripts/release-cut.mjs pick ${version} --repo private --sha ${sha} --reason "Include demo project ${folder}". `
        + `To omit deliberately: RV_DEMO_PROJECTS_ALLOW_MISSING=${folder}${code ? ` or RV_DEMO_PROJECTS_ALLOW_MISSING=${code}` : ''}` });
    }
  }
  const blocking = [...missing].filter(([folder, { code }]) => !allow.has(folder) && !(code && allow.has(code)));
  if (blocking.length === 0) return { ref, allowedMissing: [...missing.keys()], ...(referenceRef ? { notices } : {}) };
  throw new Error(`Demo projects: ${blocking.length} demo:true project(s) would be missing from this --demo deploy:\n`
    + blocking.map(([folder, { code, reason }]) => `  - ${folder}${code ? ` (code ${code})` : ''}: ${reason}`).join('\n')
    + `\nThe Private root is ${resolution}. To omit a project on purpose: RV_DEMO_PROJECTS_ALLOW_MISSING=<code>,...`);
}

//! Validate the copy, never the source: ignore rules may have removed essential bytes (F4a).
function validateCopy(destDir, project) {
  const copied = new Set(project.files);
  const present = (rel) => {
    if (typeof rel !== 'string') return false;
    const normalized = normalizePath(rel).replace(/^\.\//, '');
    const abs = containedPath(destDir, normalized);
    return copied.has(normalized) && !hasSymlink(destDir, normalized) && existsSync(abs) && lstatSync(abs).isFile();
  };
  if (!present('project.json')) throw new Error('The copy is missing project.json.');
  let manifest;
  try { manifest = withDerivedDocuments(JSON.parse(readFileSync(join(destDir, 'project.json'), 'utf8'))); }
  catch { throw new Error('The copied project.json is invalid.'); }
  if (!Array.isArray(manifest?.documents) || manifest.documents.length === 0) {
    throw new Error('The copied project.json has no documents.');
  }
  for (const doc of manifest.documents) {
    if (!present(doc?.path)) throw new Error(`The copy is missing document "${doc?.path}".`);
  }
  const start = startOf(manifest);
  if (start.declared && !present(start.path)) throw new Error(`The copy is missing start document ${start.label}.`);
}

//! Copy bytes unchanged; publish the sorted discovery list only after every copy validates.
export function stageDemoProjects(distDir, plan, { appLibraryStaged = true } = {}) {
  const projects = [];
  // The actual compiled artifact, before the first project copy: an app answer
  // promised by preflight must not quietly switch to a hosted same-id asset.
  // Projects-only callers do not stage the app library. The demo build keeps
  // the default and checks its actual compiled artifact, never a fixture/source manifest.
  if (appLibraryStaged) assertDemoAppLibrary(plan, join(distDir, 'library'));
  // Recheck every source before the first staging write, even if planning preceded a build.
  for (const project of plan.projects) {
    try {
      assertProjectDistributable(project.srcDir, project.librarySources, 'demo staging');
      if (!project.libraryPlan?.libraries.length) continue;
      validateDemoLibraries(planProjectLibraries(project.srcDir, project.librarySources, { excludeDevOnly: true }), project.libraryGit ?? defaultGit);
    } catch (error) { throw new Error(`Demo project "${project.folder}": ${error.message}`); }
  }
  for (const project of [...plan.projects].sort((a, b) => a.code.localeCompare(b.code))) {
    try {
      if (typeof project.code !== 'string' || !DEMO_CODE_RE.test(project.code)) throw new Error('Invalid demo code.');
      const destRel = `${DEMO_PROJECTS_PREFIX}/${project.code}`;
      const destDir = destinationPath(distDir, destRel);
      mkdirSync(destDir, { recursive: true });
      for (const rel of project.files) {
        const source = containedPath(project.srcDir, rel);
        if (hasSymlink(project.srcDir, rel)) throw new Error(`Planned file "${rel}" became a symlink.`);
        const dest = destinationPath(distDir, `${destRel}/${rel}`);
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(source, dest);
      }
      // B10': the demo folder's devOnly rule, on the FINAL artefacts of this root —
      // row, file and preview leave the copy; F4a and the probe then see the pruned set.
      const pruned = pruneDevOnlyDocuments(destDir, { conventionalThumbnails: true });
      const startRel = typeof project.startDocument === 'string' ? normalizePath(project.startDocument) : null;
      if (startRel && pruned.dropped.some((rel) => normalizePath(rel) === startRel)) {
        throw new Error(`The start document "${startRel}" is devOnly and was pruned.`);
      }
      validateCopy(destDir, project);
      const libraries = planProjectLibraries(destDir, project.librarySources);
      validateDemoLibraries(libraries, project.libraryGit ?? defaultGit);
      for (const library of libraries.libraries) {
        for (const rel of ['project.json', ...library.files]) destinationPath(distDir, `${destRel}/libraries/${library.projectId}/${rel}`);
      }
      if (libraries.libraries.length || libraries.realvirtualLibraryUsed) trimProjectLibraries(destDir, project.librarySources);
      projects.push({
        code: project.code, name: project.name, href: `${destRel}/`,
        ...(project.thumbnail ? { thumbnail: `${destRel}/${project.thumbnail}` } : {}),
      });
    } catch (error) {
      throw new Error(`Demo project "${project.folder}": ${error.message}`);
    }
  }
  const list = { schemaVersion: 1, projects };
  const listPath = destinationPath(distDir, DEMO_PROJECTS_LIST_FILE);
  mkdirSync(resolve(distDir), { recursive: true });
  writeFileSync(listPath, `${JSON.stringify(list, null, 2)}\n`);
  return { projects, list };
}

//! The preflight is usable before any staging writes, including the deploy's dry-run return.
export function demoProjectsReportLines(plan) {
  const lines = [`[demo-projects] ${plan.projects.length} project(s)`];
  for (const project of plan.projects) {
    const bytes = project.files.reduce((total, rel) => total + lstatSync(containedPath(project.srcDir, rel)).size, 0);
    lines.push(`  ${project.code} (${project.folder}): ${project.files.length} files, ${(bytes / (1024 * 1024)).toFixed(2)} MB, ${project.denied.length} denied, ${project.symlinks.length} symlinks`);
    if (project.devOnly?.length) lines.push(`    devOnly (pruned after copy): ${project.devOnly.join(', ')}`);
    lines.push(...project.files.slice(0, 20).map((rel) => `    ${rel}`));
    if (project.files.length > 20) lines.push('    ...');
  }
  return lines;
}

//! Manifests follow their bytes; the discovery list follows all project manifests (F12).
export function isDemoProjectManifestRel(rel) {
  return /^projects\/[^/]+\/project\.json$/i.test(rel);
}

export function demoUploadRank(rel) {
  if (isDemoProjectManifestRel(rel)) return 1;
  return rel === DEMO_PROJECTS_LIST_FILE ? 2 : 0;
}
