// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assertNotLink, copyTree, isWithin, readJson, walk } from './_rv-fs-utils.mjs';
import { MAX_DELIVERY_FILE_BYTES, SECRET_SCAN_EXTENSIONS, isSecretPath, secretContentViolation } from './_rv-guards.mjs';
import { assertNoPublishableSource } from './_rv-publishable-source.mjs';

export const LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/v1';

export function hasLfsFilter(repoRoot, path) {
  const attr = execFileSync('git', ['check-attr', 'filter', '--', path], { cwd: repoRoot, encoding: 'utf8' });
  return /:\s*filter:\s*lfs\s*$/m.test(attr);
}

//! Verifies that every Git LFS-filtered file is staged as a Git LFS v1 pointer.
export function assertLfsPointer(repoRoot) {
  // 256 MB like gitIn: `git show` of a wrongly-staged full binary (the very case this
  // assertion exists to report) overflows the 1 MB default as spawnSync git ENOBUFS,
  // which crashes the check instead of letting it state its finding.
  const gitBuffer = { maxBuffer: 256 * 1024 * 1024 };
  const indexedPaths = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, ...gitBuffer })
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
  for (const path of indexedPaths.filter((candidate) => hasLfsFilter(repoRoot, candidate))) {
    const blob = execFileSync('git', ['show', `:${path}`], { cwd: repoRoot, ...gitBuffer });
    const text = blob.toString('utf8');
    if (blob.length > 1024 || !text.startsWith('version https://git-lfs.github.com/spec/v1\n') || !/oid sha256:[0-9a-f]{64}/.test(text)) {
      throw new Error(`Staged ${path} is not a small Git LFS v1 pointer.`);
    }
  }
}

//! Rejects a build directory without matching generated provenance.
export function assertBuildProvenance(distDir, expected = {}) {
  const path = join(distDir, '.rv-build-provenance.json');
  if (!existsSync(path)) throw new Error(`Build provenance is missing: ${path}`);
  const provenance = readJson(path);
  if (expected.mode && provenance.mode !== expected.mode) throw new Error('Build provenance mode mismatch.');
  if (expected.projectKey && provenance.project !== expected.projectKey) throw new Error('Build provenance project mismatch.');
  return provenance;
}

function webDistError(code, message, cause) {
  return Object.assign(new Error(`${code}: ${message}`, { cause }), { code });
}

//! CONNECT permits hidden thumbnail directories only when their contents are images.
function assertWebDistLayout(root, { buildInput = false } = {}) {
  const noLink = (absolute, rel) => {
    try { assertNotLink(absolute); } catch (cause) {
      throw webDistError('WEB_DIST_LINK_REJECTED', rel || root, cause);
    }
  };
  noLink(root, '');
  walk(root, (absolute, rel, entry) => {
    noLink(absolute, rel);
    if (buildInput && rel === '.rv-build-provenance.json' && entry.isFile()) return;
    const parts = rel.split('/');
    const dirs = entry.isDirectory() ? parts : parts.slice(0, -1);
    if (parts.some((part, index) => part.startsWith('.')
      && !(part === '.thumbnails' && index < dirs.length))) {
      throw webDistError('WEB_DIST_DOT_PATH_REJECTED', rel);
    }
    if (entry.isFile() && dirs.includes('.thumbnails') && !/\.(webp|png|jpg|jpeg)$/i.test(rel)) {
      throw webDistError('WEB_DIST_THUMBNAIL_REJECTED', rel);
    }
    if (!entry.isDirectory() && !entry.isFile()) throw webDistError('WEB_DIST_FILE_REJECTED', rel);
  });
  for (const name of ['index.html', 'feature-chunks.json']) {
    if (!existsSync(join(root, name)) || !lstatSync(join(root, name)).isFile()) {
      throw webDistError('WEB_DIST_REQUIRED_FILE_MISSING', name);
    }
  }
  try { assertNoPublishableSource(root); } catch (cause) {
    throw webDistError('WEB_DIST_SOURCE_REJECTED', cause.message, cause);
  }
}

//! Stages the production output verbatim, with only the build provenance dotfile renamed.
export function stageWebDist(workspaceRoot, build) {
  const destination = join(resolve(workspaceRoot), 'realvirtual-web-dist');
  const source = resolve(build.distDir);
  assertWebDistLayout(source, { buildInput: true });
  let provenance;
  try { provenance = assertBuildProvenance(source, { mode: 'private' }); } catch (cause) {
    throw webDistError('WEB_DIST_PROVENANCE_INVALID', cause.message, cause);
  }
  if (!/^[a-f0-9]{64}$/i.test(provenance.sourceTreeSha256 ?? '')) {
    throw webDistError('WEB_DIST_PROVENANCE_INVALID', 'Missing sourceTreeSha256.');
  }
  if (existsSync(join(source, 'rv-build-provenance.json'))) {
    throw webDistError('WEB_DIST_PROVENANCE_INVALID', 'Provenance rename would overwrite a build file.');
  }
  // Refuse overlapping trees before replacing the vendor folder.
  if (isWithin(source, destination) || isWithin(destination, source)) {
    throw webDistError('WEB_DIST_PATH_REJECTED', 'Build and delivery paths overlap.');
  }
  assertNotLink(workspaceRoot);
  if (existsSync(destination)) assertNotLink(destination);
  rmSync(destination, { recursive: true, force: true });
  copyTree(source, destination);
  renameSync(join(destination, '.rv-build-provenance.json'), join(destination, 'rv-build-provenance.json'));
  return { provenanceId: provenance.sourceTreeSha256 };
}

//! Post-build checks cover bytes produced by Vite as well as files copied from public/.
export function assertWebDistGuards(workspaceRoot, options = {}) {
  const root = join(resolve(workspaceRoot), 'realvirtual-web-dist');
  assertWebDistLayout(root);
  walk(root, (absolute, rel, entry) => {
    if (!entry.isFile()) return;
    const workspacePath = `realvirtual-web-dist/${rel}`;
    if (statSync(absolute).size > MAX_DELIVERY_FILE_BYTES
      && (!options.lfsRepoRoot || !hasLfsFilter(options.lfsRepoRoot, workspacePath))) {
      throw webDistError('WEB_DIST_OVERSIZED_FILE', workspacePath);
    }
    const handle = openSync(absolute, 'r');
    const prefix = Buffer.alloc(100);
    let count;
    try { count = readSync(handle, prefix, 0, prefix.length, 0); } finally { closeSync(handle); }
    if (prefix.subarray(0, count).toString('utf8').startsWith(LFS_POINTER_PREFIX)) {
      throw webDistError('WEB_DIST_LFS_POINTER', workspacePath);
    }
    const lower = workspacePath.toLowerCase();
    const ext = lower.slice(lower.lastIndexOf('.'));
    if (SECRET_SCAN_EXTENSIONS.has(ext) || ext === '.css') {
      // Raw secret patterns retain the shared credential checks. Vendor bundles contain
      // dense generated strings, so neither AST parsing nor entropy heuristics apply.
      const violation = secretContentViolation(lower, ext, readFileSync(absolute, 'utf8'), { patternsOnly: true });
      if (violation) throw webDistError('WEB_DIST_SECRET_CONTENT', violation);
    }
    if (isSecretPath(workspacePath)) throw webDistError('WEB_DIST_SECRET_PATH', workspacePath);
  });
  if (options.lfsRepoRoot) assertLfsPointer(options.lfsRepoRoot);
}
