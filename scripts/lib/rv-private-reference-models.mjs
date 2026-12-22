// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Private reference models — the large real-world GLBs some harnesses measure on.
 *
 * Measurement scripts, e2e specs and spikes of the public tree want a realistic large model
 * (70 000 nodes, a 200 MB file). Those models are customer data and live only in the private
 * sibling repository, so the public tree never names them: it asks for a NEUTRAL id
 * (`cageline`, `slitter`, `fa11-workcell`) and the private sibling maps the id to its project
 * folder and file in `tests/reference-models.json`:
 *
 * ```json
 * { "models": { "cageline": { "project": "<folder under projects/>", "file": "models/<name>.glb",
 *                             "name": "<display name>", "rootMatch": "<root node name part>" } } }
 * ```
 *
 * Without the private sibling, or without the id in its table, every lookup answers `null` and
 * the caller skips exactly as it did before when the model file was missing.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

//! Path of the id table inside the private sibling.
export const REFERENCE_MODELS_FILE = 'tests/reference-models.json';

//! Candidate private sibling roots, in the order the other harnesses search them.
export function defaultPrivateRoots() {
  return [
    resolve(WEB_ROOT, '..', 'realvirtual-WebViewer-Private~'),
    resolve(WEB_ROOT, '..', 'realvirtual-web-pro'),
  ];
}

//! The first private sibling root that carries the id table, or `null`.
export function findPrivateRoot(roots = defaultPrivateRoots()) {
  return roots.find((root) => existsSync(resolve(root, REFERENCE_MODELS_FILE))) ?? null;
}

//! The raw id table (`{ <id>: { project, file, name?, rootMatch? } }`), or `null` without a sibling.
export function readPrivateReferenceModels(privateRoot = findPrivateRoot()) {
  if (!privateRoot) return null;
  const path = resolve(privateRoot, REFERENCE_MODELS_FILE);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed.models === 'object' && parsed.models !== null ? parsed.models : null;
  } catch {
    return null;
  }
}

//! The dev-server URL of a project file: `models/*.glb` under `/private-models/<project>/`,
//! everything else under `/private-assets/<project>/<path>` (the mounts of vite.config.ts).
export function privateModelUrl(project, file) {
  return file.startsWith('models/') && !file.slice('models/'.length).includes('/')
    ? `/private-models/${project}/${file.slice('models/'.length)}`
    : `/private-assets/${project}/${file}`;
}

/**
 * One reference model by neutral id, resolved against the private sibling, or `null` when the
 * sibling or the entry is absent (or the entry is malformed). `exists` tells whether the file
 * itself is on disk; a caller that needs the file checks it.
 */
export function privateReferenceModel(id, { privateRoot = findPrivateRoot() } = {}) {
  const models = readPrivateReferenceModels(privateRoot);
  const entry = models?.[id];
  if (!entry || typeof entry.project !== 'string' || typeof entry.file !== 'string') return null;
  const privateFile = `${entry.project}/${entry.file}`;
  const absPath = resolve(privateRoot, 'projects', entry.project, entry.file);
  return {
    id,
    project: entry.project,
    file: entry.file,
    privateFile,
    url: privateModelUrl(entry.project, entry.file),
    absPath,
    exists: existsSync(absPath),
    label: `private:projects/${privateFile}`,
    name: typeof entry.name === 'string' ? entry.name : id,
    rootMatch: typeof entry.rootMatch === 'string' ? entry.rootMatch : null,
  };
}
