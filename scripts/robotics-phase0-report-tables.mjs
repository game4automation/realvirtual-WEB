// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Recompute only the marked inventory tables of the requested workspace report. */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { WEB, PRIVATE, HAS_PRIVATE, codeFiles, graph, coreMcpEdges, collisionConsumers, moduleId, modulePath, isPrivateModule, staticReachable } from './lib/robotics-phase0-graph.mjs';

const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const inventory = readJson(resolve(WEB, 'tests/fixtures/robotics-phase0-inventory.json'));
const available = id => HAS_PRIVATE || !isPrivateModule(id);
if (!HAS_PRIVATE) console.log('phase0: Private sibling absent; skipping Private roots, protected modules, collision consumers and export fixtures');
inventory.coreMcpEdges = inventory.coreMcpEdges.filter(e => available(e.from) && available(e.to));
inventory.collisionConsumers = inventory.collisionConsumers.filter(e => available(e.test) && available(e.module));
assert.deepEqual(coreMcpEdges(graph(codeFiles(resolve(WEB, 'src/core')))), inventory.coreMcpEdges, 'Core/MCP inventory drift');
assert.deepEqual(collisionConsumers(graph([...codeFiles(resolve(WEB, 'tests')), ...codeFiles(resolve(PRIVATE, 'tests'))])),
  inventory.collisionConsumers, 'Collision inventory drift');
const short = path => path.replace('realvirtual-WebViewer-Private~/', 'P/').replace('realvirtual-WebViewer~/', 'W/');
const code = s => '`' + s + '`';
const table = (headers, rows) => [headers, headers.map(() => '---'), ...rows].map(row => '| ' + row.join(' | ') + ' |').join('\n');
const sections = {};
sections.EDGES = inventory.coreMcpEdges.length + ' Importstellen (W = WEB, P = Private):\n\n' + table(
  ['Von', 'Nach', 'Art', 'Importierte Symbole'], inventory.coreMcpEdges.map(e => [code(short(e.from)), code(short(e.to)), e.kind, e.names.join(', ') || 'import()']));

const manifestPath = resolve(WEB, 'tests/helpers/robotics-phase0-modules.ts');
const sf = ts.createSourceFile(manifestPath, readFileSync(manifestPath, 'utf8'), ts.ScriptTarget.Latest, true);
function literalArray(name) {
  const decl = sf.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations]).find(d => d.name.getText(sf) === name);
  assert(decl && ts.isArrayLiteralExpression(decl.initializer));
  return decl.initializer.elements.map(e => { assert(ts.isStringLiteral(e)); return e.text; });
}
const entries = literalArray('roboticsEntries').filter(available), lazy = literalArray('roboticsLazyModules').filter(available);
const modules = new Map();
sections.ROOTS = table(['Graphwurzel', 'Statisch erreichte Module', 'Verbotene Implementierungen'], entries.map(id => {
  const reached = staticReachable(modulePath(id), modules);
  const violations = lazy.filter(l => reached.has(modulePath(l)));
  assert.equal(violations.length, 0);
  return [code(short(id)), reached.size, violations.length];
}));

const counts = c => `V=${c.validation}, S=${c.standstill}, P=${c.preparation}` + (c.adapter === undefined ? '' : `, A=${c.adapter}`);
const vendors = [['ABB', 'abb', WEB], ['SEW', 'sew', WEB], ['UR', 'ur', PRIVATE], ['KUKA', 'kuka', PRIVATE], ['FANUC', 'fanuc', PRIVATE], ['NOVA', 'nova', PRIVATE]]
  .filter(([, , root]) => HAS_PRIVATE || root !== PRIVATE);
sections.EXPORTS = table(['Vendor', 'emit valid: Zaehler', 'generate valid: Zaehler', 'Referenzen'], vendors.map(([label, id, root]) => {
  const fixture = path => readJson(resolve(root, `tests/fixtures/robotics-phase0-export/${id}-true-valid-${path}.json`));
  const a = fixture('emit'), b = fixture('generate');
  assert.deepEqual(a[0].counts, a[1].counts); assert.deepEqual(b[0].counts, b[1].counts);
  return [label, counts(a[0].counts), counts(b[0].counts), '16 Dateien, je 2 Aufrufe'];
})) + '\n\nV = Validierungsaufrufe, S = Standstill-Aufbereitung, P = Template-prepare, A = UR-Adapterableitung; je erfolgreichem Einzelaufruf. Beide Betriebsarten sind in den Fixtures erfasst.';
const differentRepeats = vendors.flatMap(([, id, root]) => readdirSync(resolve(root, 'tests/fixtures/robotics-phase0-export'))
  .filter(file => file.startsWith(id + '-') && file.endsWith('.json')).flatMap(file => {
    const values = readJson(resolve(root, 'tests/fixtures/robotics-phase0-export', file));
    return JSON.stringify(values[0]) === JSON.stringify(values[1]) ? [] : [short(moduleId(resolve(root, 'tests/fixtures/robotics-phase0-export', file)))];
  }));
sections.EXPORTS += '\n\nUnterschiedliche erste/zweite Aufrufe in diesen Referenzen: ' + (differentRepeats.map(code).join(', ') || `keine (alle ${vendors.length * 16} Referenzen deterministisch identisch)`) + '.';

sections.COLLISION = inventory.collisionConsumers.length + ' direkte Importstellen; Typnamen innerhalb gemischter Imports bleiben fuer Vollstaendigkeit mit aufgefuehrt.\n\n' + table(
  ['Test/Helfer', 'Modul', 'Art', 'Importierte Symbole'], inventory.collisionConsumers.map(e => [code(short(e.test)), code(short(e.module)), e.kind, e.names.join(', ') || 'import()']));

const reportPath = resolve(WEB, '../phase0-report.md');
let report = readFileSync(reportPath, 'utf8');
for (const [name, body] of Object.entries(sections)) {
  const start = `<!-- BEGIN PHASE0 ${name} -->`, end = `<!-- END PHASE0 ${name} -->`;
  const from = report.indexOf(start), to = report.indexOf(end);
  assert(from >= 0 && to > from, `Missing report markers: ${name}`);
  report = report.slice(0, from + start.length) + '\n' + body + '\n' + report.slice(to);
}
writeFileSync(reportPath, report);
console.log(`Updated report tables: ${inventory.coreMcpEdges.length} core/MCP, ${entries.length} roots, ${vendors.length} vendors, ${inventory.collisionConsumers.length} collision imports`);
