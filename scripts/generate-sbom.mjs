// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * generate-sbom.mjs — CycloneDX software bill of materials for a package (plan-2574 Phase 4).
 *
 * Input is a directory with `package.json` + `package-lock.json`; output is the CycloneDX JSON of
 * the RUNTIME dependencies (everything except devDependencies), i.e. what `npm ci --omit=dev`
 * installs and what a customer's scanner judges. The customer workspace staging calls this for the
 * staged core and for the PRUNED private package, so the SBOM describes exactly what is delivered.
 *
 * Why the dev filter is applied here and not with `npm sbom --omit=dev`: npm's own `--omit=dev`
 * (verified with npm 11.20, lock-only mode) drops every runtime package that a dev package ALSO
 * reaches - `ws` (mqtt), `acorn`, `fflate`, `debug` and ~50 more vanished from the core SBOM. So
 * npm produces the complete tree from the lockfile and the runtime set is taken from the
 * lockfile's own `dev` flags, which `npm audit --omit=dev` and `npm ci --omit=dev` use as well.
 * `--package-lock-only` is mandatory: without it npm reads whatever happens to be installed.
 *
 * The output is made reproducible: the generation timestamp is dropped and the serial number is
 * derived from the content, so an unchanged lockfile yields a byte-identical SBOM.
 *
 * Usage:
 *   node scripts/generate-sbom.mjs <package-dir> <output.cdx.json>
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SBOM_ARGS = Object.freeze(['sbom', '--package-lock-only', '--sbom-format', 'cyclonedx']);

function quoteNpmArg(argument) {
  return /[\s"^&|<>()%!]/.test(argument) ? `"${argument.replace(/"/g, '""')}"` : argument;
}

/** The real process runner; same contract as `spawnSync(..., { encoding: 'utf8' })`. */
export function defaultSbomRunner(command, args, { cwd }) {
  const options = { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 };
  if (process.platform !== 'win32') return spawnSync(command, args, options);
  // Node refuses to spawn .cmd without a shell (CVE-2024-27980): build a quoted command line.
  return spawnSync([`${command}.cmd`, ...args.map(quoteNpmArg)].join(' '), { ...options, shell: true });
}

function firstLine(text) {
  return String(text ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
}

function readJsonFile(path, what) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`SBOM: cannot read ${what} ${path}: ${error.message}`);
  }
}

function lockEntryName(key, entry) {
  if (entry?.name) return entry.name;
  const index = key.lastIndexOf('node_modules/');
  return index === -1 ? key : key.slice(index + 'node_modules/'.length);
}

//! Node's lookup: `<parent>/node_modules/<name>`, then the same one directory level up, to the root.
function resolveLockKey(packages, parentKey, name) {
  let base = parentKey;
  for (;;) {
    const candidate = base ? `${base}/node_modules/${name}` : `node_modules/${name}`;
    if (Object.prototype.hasOwnProperty.call(packages, candidate)) return candidate;
    if (!base) return null;
    const index = base.lastIndexOf('/node_modules/');
    base = index === -1 ? '' : base.slice(0, index);
  }
}

const RUNTIME_EDGE_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'];

/**
 * `name@version` of every lockfile package `npm ci --omit=dev` installs: reachable from the root
 * without following the root's devDependencies, and not flagged `dev`. `devOptional` stays: npm
 * only drops it when dev AND optional are omitted. Unreachable (extraneous) entries do not count.
 */
export function runtimePackageIds(lock) {
  const packages = lock?.packages ?? {};
  const reachable = new Set();
  const queue = [''];
  while (queue.length) {
    const key = queue.shift();
    const entry = packages[key];
    if (!entry) continue;
    if (entry.link && typeof entry.resolved === 'string' && !reachable.has(entry.resolved)) {
      reachable.add(entry.resolved);
      queue.push(entry.resolved);
    }
    for (const field of RUNTIME_EDGE_FIELDS) {
      for (const name of Object.keys(entry[field] ?? {})) {
        const resolved = resolveLockKey(packages, key, name);
        if (!resolved || reachable.has(resolved)) continue;
        reachable.add(resolved);
        queue.push(resolved);
      }
    }
  }
  const ids = new Set();
  for (const key of reachable) {
    const entry = packages[key];
    // Only installed packages: workspace folders and link pointers are not components.
    if (!key.includes('node_modules/') || !entry || entry.dev || entry.link || !entry.version) continue;
    ids.add(`${lockEntryName(key, entry)}@${entry.version}`);
  }
  return ids;
}

function componentId(component) {
  return `${component.name}@${component.version}`;
}

/** Keeps the runtime components (and their edges) of a complete npm SBOM. */
export function filterSbomToRuntime(sbom, lock) {
  const runtime = runtimePackageIds(lock);
  const components = (sbom.components ?? []).filter((component) => runtime.has(componentId(component)));
  const kept = new Set(components.map((component) => component['bom-ref']));
  const rootRef = sbom.metadata?.component?.['bom-ref'];
  if (rootRef) kept.add(rootRef);
  const dependencies = (sbom.dependencies ?? [])
    .filter((dependency) => kept.has(dependency.ref))
    .map((dependency) => ({ ...dependency, dependsOn: (dependency.dependsOn ?? []).filter((ref) => kept.has(ref)) }));
  const present = new Set(components.map(componentId));
  const missing = [...runtime].filter((id) => !present.has(id)).sort();
  return { sbom: { ...sbom, components, dependencies }, missing };
}

/** Drops the timestamp and derives the serial number from the content (reproducible output). */
export function normalizeSbom(sbom) {
  const metadata = { ...(sbom.metadata ?? {}) };
  delete metadata.timestamp;
  const { serialNumber: _serial, ...rest } = { ...sbom, metadata };
  const digest = createHash('sha256').update(JSON.stringify(rest)).digest('hex');
  // RFC 4122 layout with version nibble 5 / variant 10xx, so validators accept it as a UUID.
  const variant = ((parseInt(digest[16], 16) & 0x3) | 0x8).toString(16);
  const uuid = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
  const ordered = {};
  for (const [key, value] of Object.entries(rest)) {
    ordered[key] = value;
    if (key === 'specVersion') ordered.serialNumber = `urn:uuid:${uuid}`;
  }
  if (!ordered.serialNumber) ordered.serialNumber = `urn:uuid:${uuid}`;
  return ordered;
}

function runtimeDependencyCount(manifest) {
  return ['dependencies', 'optionalDependencies']
    .reduce((sum, field) => sum + Object.keys(manifest?.[field] ?? {}).length, 0);
}

/**
 * Generates the runtime CycloneDX SBOM of `dir`. Throws on every failure: a missing manifest or
 * lockfile, a failing npm call, broken JSON, a non-CycloneDX result, an empty SBOM for a package
 * that declares runtime dependencies, a runtime package npm left out, or a forbidden name prefix.
 *
 * @param {string} dir
 * @param {{ runner?: Function, forbiddenPrefixes?: string[] }} [options]
 */
export function generateSbom(dir, options = {}) {
  const root = resolve(dir);
  const runner = options.runner ?? defaultSbomRunner;
  const manifestPath = join(root, 'package.json');
  const lockPath = join(root, 'package-lock.json');
  if (!existsSync(manifestPath)) throw new Error(`SBOM: no package.json in ${root}.`);
  if (!existsSync(lockPath)) throw new Error(`SBOM: no package-lock.json in ${root} - the SBOM is generated from the lockfile only.`);
  const manifest = readJsonFile(manifestPath, 'manifest');
  const lock = readJsonFile(lockPath, 'lockfile');
  let result;
  try {
    result = runner('npm', [...SBOM_ARGS], { cwd: root });
  } catch (error) {
    throw new Error(`SBOM: npm sbom could not be started in ${root}: ${error?.message ?? error}`);
  }
  if (!result || result.error) throw new Error(`SBOM: npm sbom could not be started in ${root}: ${result?.error?.message ?? 'no result'}`);
  if (result.status !== 0) {
    throw new Error(`SBOM: npm sbom failed in ${root} (status ${result.status}): ${firstLine(result.stderr) || firstLine(result.stdout) || 'no output'}`);
  }
  let raw;
  try {
    raw = JSON.parse(String(result.stdout ?? ''));
  } catch (error) {
    throw new Error(`SBOM: npm sbom returned broken JSON in ${root}: ${error.message}`);
  }
  if (raw?.bomFormat !== 'CycloneDX' || !Array.isArray(raw.components) || !Array.isArray(raw.dependencies)) {
    throw new Error(`SBOM: npm sbom in ${root} did not return a CycloneDX document with components and dependencies.`);
  }
  const { sbom, missing } = filterSbomToRuntime(raw, lock);
  if (missing.length) {
    throw new Error(`SBOM: ${missing.length} runtime package(s) of the lockfile are missing from the SBOM in ${root}: `
      + `${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ', ...' : ''}`);
  }
  if (runtimeDependencyCount(manifest) > 0 && sbom.components.length === 0) {
    throw new Error(`SBOM: empty SBOM for ${root}, although package.json declares runtime dependencies.`);
  }
  const forbidden = sbom.components.filter((component) =>
    (options.forbiddenPrefixes ?? []).some((prefix) => String(component.name).toLowerCase().startsWith(prefix.toLowerCase())));
  if (forbidden.length) {
    throw new Error(`SBOM: forbidden package(s) in ${root}: ${forbidden.map(componentId).join(', ')}`);
  }
  return normalizeSbom(sbom);
}

/** {@link generateSbom} and write the result to `outputPath` (directories are created). */
export function writeSbom(dir, outputPath, options = {}) {
  const sbom = generateSbom(dir, options);
  mkdirSync(dirname(resolve(outputPath)), { recursive: true });
  writeFileSync(outputPath, JSON.stringify(sbom, null, 2) + '\n');
  return sbom;
}

/**
 * Where a customer workspace carries its two SBOMs, relative to the workspace root. A root `sbom/`
 * folder, never `docs/`: a root `docs/` collides with the customer's own machine documentation.
 */
export const WORKSPACE_SBOM_FILES = Object.freeze({
  core: 'sbom/realvirtual-web.cdx.json',
  private: 'sbom/realvirtual-web-private.cdx.json',
});

/**
 * Writes both workspace SBOMs (`WORKSPACE_SBOM_FILES`) from the STAGED packages: the core as
 * delivered and the private package after its lockfile was pruned, so each SBOM describes exactly
 * what the customer's `npm ci` installs. Called by the customer workspace staging
 * (`_workspace-lib.mjs`); any failure throws, which stops the staging and with it the delivery.
 */
export function writeWorkspaceSboms(workspaceRoot, coreDir, privateDir, options = {}) {
  try {
    const core = writeSbom(coreDir, join(workspaceRoot, ...WORKSPACE_SBOM_FILES.core.split('/')), options);
    const priv = writeSbom(privateDir, join(workspaceRoot, ...WORKSPACE_SBOM_FILES.private.split('/')), options);
    return { core, private: priv };
  } catch (error) {
    throw new Error(`Workspace SBOM generation failed, the delivery stops here: ${error.message}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [dir, output] = process.argv.slice(2);
  if (!dir || !output) {
    console.error('Usage: node scripts/generate-sbom.mjs <package-dir> <output.cdx.json>');
    process.exitCode = 2;
  } else {
    try {
      const sbom = writeSbom(dir, output);
      console.log(`[sbom] ${output}: ${sbom.components.length} runtime component(s).`);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
