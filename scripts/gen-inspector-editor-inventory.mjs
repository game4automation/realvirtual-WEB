// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Regenerate the inspector inventory without running Vitest or a typecheck.
 * Uses the same discovery/classifier and serialization as the inventory tests.
 * Community: node scripts/gen-inspector-editor-inventory.mjs
 * Private:   node scripts/gen-inspector-editor-inventory.mjs --private
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const WEB = fileURLToPath(new URL('..', import.meta.url));
const privateInventory = process.argv.includes('--private');
const ROOT = privateInventory ? resolve(WEB, '../realvirtual-WebViewer-Private~') : WEB;
// Transpile only these source-scanning helpers; no test module or viewer is loaded.
const compiled = await build({ stdin: { contents: `
  export * from './tests/helpers/inspector-editor-coverage';
  export { classifyInspectorEditors } from './src/core/hmi/inspector-editor-classifier';
`, resolveDir: WEB }, bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false });
const helperModule = { exports: {} };
new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(
  createRequire(import.meta.url), helperModule, helperModule.exports);
const { loadInspectorRegistry, classifyInspectorEditors, inspectorDiscovery, inspectorExclusions,
  inspectorDiscoveryProblems, reviewProblems, inspectorSpots } = helperModule.exports;
const destination = resolve(ROOT, 'tests/fixtures', privateInventory
  ? 'inspector-editor-inventory.private.json' : 'inspector-editor-inventory.json');
const previous = readFileSync(destination, 'utf8');
const inventory = JSON.parse(previous);
const components = loadInspectorRegistry(ROOT, WEB, privateInventory ? undefined
  : { inactiveRegistrars: ['registerRobotToolSocketInspector'] });
const findings = classifyInspectorEditors(components);
const predicate = Object.fromEntries(Object.entries(findings).filter(([, entry]) => entry.kind === 'predicate'));
const review = Object.fromEntries(Object.entries(findings).filter(([, entry]) => entry.kind === 'review'));
const problems = [...inspectorDiscoveryProblems(components), ...reviewProblems(ROOT, review, WEB)];
if (problems.length) throw new Error(problems.join('\n'));
if (!privateInventory) {
  const file = 'src/core/hmi/rv-ik-path-field-renderer.body.tsx';
  const line = readFileSync(resolve(WEB, file), 'utf8').split(/\r?\n/)
    .findIndex(source => source.includes('const executeEdit = async'));
  if (line < 0) throw new Error('IKPath.Path command dispatcher anchor is missing');
  inventory.curatedReview['IKPath.Path'].location = `${file}:${line + 1}`;
}
const counts = Object.fromEntries([1, 2, 3, 7, 9, 10, 12].map(rule => [rule, {
  predicate: Object.values(predicate).filter(entry => entry.rules.includes(rule)).length,
  review: new Set([...Object.entries(review), ...Object.entries(inventory.curatedReview)]
    .filter(([, entry]) => entry.rules.includes(rule)).map(([key]) => key)).size,
}]));
Object.assign(inventory, {
  plan: '2446 Phase 0 R4 (absorbs plan-2294)',
  coverage: { componentTypes: components.length,
    fields: components.reduce((sum, component) => sum + Object.keys(component.schema).length, 0),
    rawFields: components.reduce((sum, component) => sum + Object.keys(component.rawFields ?? {}).length, 0) },
  counts, discovery: inspectorDiscovery(components), exclusions: inspectorExclusions(components), predicate, review,
  ...(!privateInventory ? inspectorSpots(ROOT) : {}),
});
// Preserve the established one-record-per-line inventory format.
const json = '{\n' + Object.entries(inventory).map(([key, value]) =>
  '  ' + JSON.stringify(key) + ': ' + (value && typeof value === 'object' && !Array.isArray(value)
    ? '{\n' + Object.entries(value).map(([name, entry]) => '    ' + JSON.stringify(name) + ': ' + JSON.stringify(entry)).join(',\n') + '\n  }'
    : Array.isArray(value) ? '[\n' + value.map(entry => '    ' + JSON.stringify(entry)).join(',\n') + '\n  ]'
      : JSON.stringify(value))).join(',\n') + '\n}\n';
writeFileSync(destination, previous.includes('\r\n') ? json.replace(/\n/g, '\r\n') : json);
console.log(`Generated ${destination}`);
