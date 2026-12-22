// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { anyGlobMatches, componentFromManual, normalizeText } from './rv-third-party-notices.mjs';

const posix = value => String(value).replace(/\\/g, '/');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const isWasm = name => /\.wasm$/i.test(name);

/** One registry per notices instance, shared by the main and all worker Rollup passes. */
export function createWasmNotices() {
  const origins = new Map();
  const sources = new Set();
  const assets = new Map();
  const unknownModules = new Set();
  let expected = [];

  function registerAssetOrigin(fileName, sourcePath) {
    const name = posix(fileName);
    if (!isWasm(name)) return;
    const source = resolve(sourcePath);
    const registered = origins.get(name) ?? new Set();
    registered.add(source);
    origins.set(name, registered);
    sources.add(source);
  }

  function recordModule(id, cleanModuleId) {
    const source = cleanModuleId(id);
    if (source && isWasm(source)) sources.add(resolve(source));
    else if (/^data:application\/wasm[;,]/i.test(id ?? '')) unknownModules.add(id);
    else if (/\.wasm(?:[?#]|$)/i.test(id ?? '')) {
      const virtual = posix(id).split(/[?#]/, 1)[0];
      if (![...sources].some(path => virtual.endsWith(posix(path)))) unknownModules.add(id);
    }
  }

  function recordBundle(bundle, { rootDir, cleanModuleId }) {
    for (const item of Object.values(bundle)) {
      if (item.type === 'chunk') {
        for (const id of Object.keys(item.modules ?? {})) recordModule(id, cleanModuleId);
      } else if (item.type === 'asset' && isWasm(item.fileName)) {
        assets.set(item.fileName, item.source);
        for (const original of item.originalFileNames ?? []) {
          const source = isAbsolute(original) ? original : resolve(rootDir, original);
          if (isWasm(source)) registerAssetOrigin(item.fileName, source);
        }
      }
    }
  }

  /** Includes source modules even when Vite library mode inlines them as data URLs. */
  function collect({ components, problems, packageRootOf, firstPartyNames, manual, licenseTextsDir }) {
    const added = [];
    expected = [];
    for (const id of unknownModules) problems.push(`WASM module has no known origin: ${id.slice(0, 100)}`);
    for (const [fileName, bytes] of assets) {
      const registered = origins.get(posix(fileName));
      if (!registered?.size) {
        problems.push(`WASM asset has no known origin: ${fileName}`);
        continue;
      }
      for (const source of registered) {
        try {
          if (hash(bytes) !== hash(readFileSync(source))) problems.push(`WASM asset differs from its origin: ${fileName} (${source})`);
        } catch (error) { problems.push(`WASM origin ${source}: ${error.message}`); }
      }
    }
    for (const source of [...sources].sort()) {
      try {
        const sidecar = `${source}.json`;
        const packageRoot = packageRootOf(source);
        const pkg = packageRoot ? JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) : null;
        const own = !pkg || firstPartyNames.has(pkg.name);
        if (existsSync(sidecar)) {
          const records = componentsFromWasmSidecar(source, { licenseTextsDir });
          added.push(...records);
          expected.push(...records.map(({ name, version }) => ({ name, version, source })));
          continue;
        }
        if (own) throw new Error(`own WASM requires a sidecar: ${sidecar}`);
        const names = [posix(source), ...[...origins].filter(([, paths]) => paths.has(source)).map(([name]) => name)];
        const manualCovered = manual.some(entry => Array.isArray(entry?.match) && anyGlobMatches(entry.match, names)
          && components.some(c => c.origin === 'manual' && c.name === entry.name && c.version === String(entry.version ?? '')));
        const packageCovered = components.some(c => c.origin === 'npm' && c.name === pkg.name && c.version === String(pkg.version ?? '0.0.0'));
        if (!manualCovered && !packageCovered) throw new Error(`WASM package ${pkg.name} ${pkg.version} has no generated notices entry`);
      } catch (error) { problems.push(`WASM ${source}: ${error.message}`); }
    }
    return added;
  }

  return { registerAssetOrigin, recordModule, recordBundle, collect,
    sourcePaths: () => [...sources],
    validateRendered: text => validateWasmCrates(text, expected),
  };
}

/** All declared original texts are mandatory; canonical fallback requires an explicit reason. */
export function componentsFromWasmSidecar(wasmPath, { licenseTextsDir } = {}) {
  const sidecar = `${wasmPath}.json`;
  const data = JSON.parse(readFileSync(sidecar, 'utf8'));
  if (!/^[a-f0-9]{64}$/i.test(data.sha256 ?? '') || hash(readFileSync(wasmPath)) !== data.sha256.toLowerCase()) {
    throw new Error(`WASM sha256 mismatch: ${sidecar}`);
  }
  if (!Array.isArray(data.deps) || !data.deps.length) throw new Error(`WASM deps[] missing or empty: ${sidecar}`);
  const noticeText = data.noticeFile ? normalizeText(readFileSync(resolve(dirname(sidecar), data.noticeFile), 'utf8')) : '';
  return data.deps.map(dep => {
    if (!dep.name || !dep.version || !dep.license || !dep.source || !Array.isArray(dep.licenseFiles)) {
      throw new Error(`Invalid WASM dependency ${dep.name ?? '(unnamed)'} in ${sidecar}: name/version/license/source/licenseFiles[] required`);
    }
    const licenseText = dep.licenseFiles.map(file => normalizeText(readFileSync(resolve(dirname(sidecar), file), 'utf8'))).join('\n\n');
    const canonical = dep.licenseFiles.length === 0 && dep.licenseText === 'canonical'
      && typeof dep.licenseTextReason === 'string' && dep.licenseTextReason.trim();
    if (!licenseText && !canonical) throw new Error(`WASM dependency ${dep.name} ${dep.version}: licenseFiles[] must supply original texts (${sidecar})`);
    const component = componentFromManual({ ...dep, licenseText,
      copyright: Array.isArray(dep.copyright) ? dep.copyright : String(dep.copyright ?? '').split('\n').filter(Boolean),
      linking: 'static', files: [basename(wasmPath)],
      notes: canonical ? [`Canonical licence text: ${dep.licenseTextReason}`] : [],
    }, { baseDir: dirname(sidecar), licenseTextsDir, origin: 'rust' });
    // NOTICE/COPYRIGHT files are kept verbatim with the licence, including vendored modifications.
    if (noticeText) component.noticeText = noticeText;
    return component;
  });
}

/** Check complete component lines, so a similarly named crate cannot hide a missing entry. */
export function validateWasmCrates(text, expected) {
  const lines = new Set(normalizeText(text).split('\n'));
  return expected.filter(({ name, version }) => !lines.has(`${name} ${version}`))
    .map(({ name, version, source }) => `WASM crate missing from rendered notices: ${name} ${version} (${source})`);
}
