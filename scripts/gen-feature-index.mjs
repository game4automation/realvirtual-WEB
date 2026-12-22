// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * gen-feature-index.mjs — writes the generated feature and model-option indices (plan-2674,
 * plan-2598 2.0, plan-2695 P3).
 *
 *   - `src/features/core-features.index.ts` from the `// @feature-index core <order>` markers
 *     of `src/features/*.register.ts`;
 *   - `src/plugins/models/model-options.index.ts` from each model folder's `model-options.ts`,
 *     in folder order (also without a private sibling);
 *   - with the private sibling: `src/private-plugins.generated.ts` (customer tier = exactly the
 *     commercial registrations) and `src/internal-plugins.generated.ts` (restricted + internal)
 *     from the registrations of its `tier-manifest.json`, in manifest order.
 * Render and parse rules: scripts/lib/feature-index.mjs.
 *
 * Usage: `npm run gen:feature-index` writes; `-- --check` exits 1 when an index is stale and
 * names the cause. `--root <dir>` / `--private <dir>` run against other trees (tests);
 * `--private none` skips the private indices.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CORE_INDEX_FILE, FeatureIndexError, GENERATOR_COMMAND, PRIVATE_CUSTOMER_EXPORT, PRIVATE_CUSTOMER_INDEX_FILE,
  PRIVATE_INTERNAL_EXPORT, PRIVATE_INTERNAL_INDEX_FILE, collectCoreEntries, parseCoreIndex, parsePrivateIndexIds,
  partitionPrivateEntries, renderCoreIndex, renderPrivateCustomerIndex, renderPrivateInternalIndex,
  MODEL_OPTIONS_INDEX_FILE, collectModelOptionEntries, parseModelOptionsIndex, renderModelOptionsIndex,
} from './lib/feature-index.mjs';
import { featureTier } from './lib/rv-deliverable-features.mjs';
import { loadTierManifest } from './_workspace-lib.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

//! The register files of a tree as `[{ rel, text }]`.
export function readRegisterFiles(root = REPO_ROOT) {
  const dir = join(root, 'src/features');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith('.register.ts')).sort()
    .map((n) => ({ rel: `src/features/${n}`, text: readFileSync(join(dir, n), 'utf8') }));
}

//! Direct model folders containing model-options.ts, sorted by plain folder code units.
export function readModelOptionFiles(root = REPO_ROOT) {
  const dir = join(root, 'src/plugins/models');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory())
    .map((e) => e.name).sort()
    .filter((name) => existsSync(join(dir, name, 'model-options.ts')))
    .map((name) => ({ rel: `src/plugins/models/${name}/model-options.ts` }));
}

//! The private sibling of a WEB tree, or null when it has none (community checkout).
export function defaultPrivateRoot(root = REPO_ROOT) {
  const dir = resolve(root, '..', 'realvirtual-WebViewer-Private~');
  return existsSync(join(dir, 'tier-manifest.json')) ? dir : null;
}

//! Every generated index: `[{ rel, root, text, entries, label, exportName? }]` (text = exact LF content).
export function renderFeatureIndices(root = REPO_ROOT, privateRoot = defaultPrivateRoot(root)) {
  const core = collectCoreEntries(readRegisterFiles(root));
  const out = [{ rel: CORE_INDEX_FILE, root, text: renderCoreIndex(core), entries: core, label: 'core' }];
  if (privateRoot) {
    const { customer, internal } = partitionPrivateEntries(loadTierManifest(privateRoot), featureTier);
    out.push(
      { rel: PRIVATE_CUSTOMER_INDEX_FILE, root: privateRoot, text: renderPrivateCustomerIndex(customer), entries: customer, label: 'private customer', exportName: PRIVATE_CUSTOMER_EXPORT },
      { rel: PRIVATE_INTERNAL_INDEX_FILE, root: privateRoot, text: renderPrivateInternalIndex(internal), entries: internal, label: 'private internal', exportName: PRIVATE_INTERNAL_EXPORT },
    );
  }
  const options = collectModelOptionEntries(readModelOptionFiles(root));
  out.push({ rel: MODEL_OPTIONS_INDEX_FILE, root, text: renderModelOptionsIndex(options), entries: options, label: 'model options' });
  return out;
}

const keyOf = (e) => e.binding ?? e.id;
const sourceOf = (e) => (e.binding
  ? `${e.rel} carries // @feature-index core ${e.order}${e.origin ? ` origin=${e.origin}` : ''}`
  : `tier-manifest.json registers it, tier ${e.tier}`);

//! Why an index on disk differs from the rendered one (one line per cause).
export function staleReasons(root, out) {
  const path = join(out.root ?? root, out.rel);
  if (!existsSync(path)) return [`${out.rel} is missing`];
  const disk = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
  if (disk === out.text) return [];
  const reasons = [];
  const modelOptions = out.rel === MODEL_OPTIONS_INDEX_FILE;
  const key = modelOptions ? (e) => e.module : keyOf;
  let have = [];
  try {
    have = modelOptions ? parseModelOptionsIndex(disk)
      : out.exportName ? parsePrivateIndexIds(disk, out.exportName) : parseCoreIndex(disk).map((e) => e.binding);
  } catch { reasons.push(`${out.rel} was edited by hand`); }
  const haveKeys = new Set(have);
  const wantKeys = new Set(out.entries.map(key));
  for (const e of out.entries) if (!haveKeys.has(key(e))) reasons.push(`${out.rel} misses ${key(e)} (${modelOptions ? `${e.rel} exists` : sourceOf(e)})`);
  for (const k of have) {
    if (!wantKeys.has(k)) {
      reasons.push(modelOptions
        ? `${out.rel} lists ${k}, but src/plugins/models/${k.slice(2)}.ts has no file any more`
        : out.exportName
        ? `${out.rel} lists ${k}, which is not a ${out.label.replace('private ', '')} registration of tier-manifest.json`
        : `${out.rel} lists ${k}, but no register file carries its marker any more`);
    }
  }
  if (!reasons.length) reasons.push(`${out.rel} differs from the generator output (order or form)`);
  return reasons;
}

function main(argv) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const root = arg('--root') ? resolve(arg('--root')) : REPO_ROOT;
  const privateArg = arg('--private');
  const privateRoot = privateArg === 'none' ? null : privateArg ? resolve(privateArg) : defaultPrivateRoot(root);
  let outputs;
  try {
    outputs = renderFeatureIndices(root, privateRoot);
  } catch (error) {
    if (!(error instanceof FeatureIndexError)) throw error;
    console.error(error.message);
    return 1;
  }
  const summary = outputs.map((o) => `${o.label} ${o.entries.length}`).join(' · ');
  if (argv.includes('--check')) {
    const reasons = outputs.flatMap((o) => staleReasons(root, o));
    if (reasons.length) {
      console.error(reasons.map((r) => `stale: ${r}`).join('\n') + `\n  run: ${GENERATOR_COMMAND}`);
      return 1;
    }
    console.log(`feature index ok · ${summary}`);
    return 0;
  }
  for (const o of outputs) {
    const path = join(o.root, o.rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, o.text);
  }
  console.log(`feature index written · ${summary}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
