// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { assertNotLink, copyTree, walk } from '../_rv-fs-utils.mjs';

export const isWasmCompanionPath = path => /(?:\.wasm\.json|\.THIRD-PARTY-NOTICES\.txt)$|\.licenses(?:[\\/]|$)/i.test(path);

/** Tier/exclusion checks use the binary's rule for its standard companion paths. */
export function wasmOwnerPath(path) {
  return path.replace(/\.wasm\.json$/i, '.wasm')
    .replace(/\.licenses(?:[\\/].*)?$/i, '.wasm')
    .replace(/\.THIRD-PARTY-NOTICES\.txt$/i, '.wasm');
}

/** A companion is delivered only through the WASM that owns it, never by its own tier rule. */
export function copyWasmCompanions(source, destination) {
  if (!/\.wasm$/i.test(source)) return;
  const stem = source.slice(0, -5);
  const targetStem = destination.slice(0, -5);
  for (const [from, to] of [[`${source}.json`, `${destination}.json`],
    [`${stem}.THIRD-PARTY-NOTICES.txt`, `${targetStem}.THIRD-PARTY-NOTICES.txt`]]) {
    if (!existsSync(from)) continue;
    assertNotLink(from);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
  if (existsSync(`${stem}.licenses`)) copyTree(`${stem}.licenses`, `${targetStem}.licenses`);
  if (!existsSync(`${source}.json`)) return;
  const { noticeFile } = JSON.parse(readFileSync(`${source}.json`, 'utf8'));
  if (!noticeFile) return;
  const from = resolve(dirname(source), noticeFile);
  const rel = relative(dirname(source), from);
  if (rel.startsWith('..') || resolve(dirname(destination), rel) === dirname(destination)) {
    throw new Error(`WASM noticeFile must stay beside its sidecar: ${source}`);
  }
  assertNotLink(from);
  const to = join(dirname(destination), rel);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

export function stageWasmSourceTree(source, destination, allowPath = () => true) {
  if (!existsSync(source)) return;
  assertNotLink(source);
  const notices = new Set();
  walk(source, (absolute, rel, entry) => {
    if (entry.isDirectory() && /\.licenses$/i.test(rel)) return false;
    if (!entry.isFile() || !/\.wasm\.json$/i.test(rel)) return;
    try {
      const { noticeFile } = JSON.parse(readFileSync(absolute, 'utf8'));
      if (noticeFile) notices.add(resolve(dirname(absolute), noticeFile));
    } catch { /* A selected broken sidecar is reported when copying its WASM below. */ }
  });
  walk(source, (absolute, rel, entry) => {
    if (isWasmCompanionPath(rel)) return false;
    if (entry.isDirectory() || entry.isSymbolicLink()) { assertNotLink(absolute); return; }
    if (!entry.isFile() || notices.has(resolve(absolute)) || !allowPath(rel)) return;
    assertNotLink(absolute);
    const target = join(destination, rel);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(absolute, target);
    copyWasmCompanions(absolute, target);
  });
}
