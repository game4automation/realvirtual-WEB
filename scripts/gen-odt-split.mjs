// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Splits `schema/v1/rv-odt.json` (the source of truth) into four generated files so component
 * descriptions and UI annotations stay out of the eager startup bundle:
 *
 *  - `schema/v1/rv-odt.structure.json`    the same document without any `description` string;
 *    the component registry imports THIS one eagerly.
 *    Property `hasRules` markers are derived from type-level rule dependencies.
 *  - `schema/v1/rv-odt.descriptions.json` flat map `"<path>" -> description`; the path is the key
 *    path from the document root joined with "/" (e.g. `$defs/Drive/properties/TargetSpeed`).
 *    Loaded on demand through a dynamic `import()` (rv-component-schema-info.ts).
 *
 *  - `schema/v1/rv-odt.ui.json` flat path map of property `group`, `advanced`, `visibleWhen`, `unsetValue`
 *    and type-level `rules` (direct children of `$defs`). Properties NAMED after keywords stay.
 *  - `schema/v1/rv-odt.deferred.json` runtime definitions installed by data components
 *    only when their feature activates; the canonical schema retains every definition.
 *
 * A `description` key is only stripped where it is a keyword: a property that is itself NAMED
 * "description" lives inside a `properties` map and is an object, so it stays.
 *
 * Usage: `node scripts/gen-odt-split.mjs` writes the files; `--check` exits 1 when they are stale.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA_DIR = join(ROOT, 'schema', 'v1');
export const SOURCE_FILE = join(SCHEMA_DIR, 'rv-odt.json');
export const STRUCTURE_FILE = join(SCHEMA_DIR, 'rv-odt.structure.json');
export const UI_FILE = join(SCHEMA_DIR, 'rv-odt.ui.json');
// Data-only components whose registry/schema is activated on demand. The canonical
// rv-odt.json and its documentation remain complete; only runtime structure is split.
export const DEFERRED_FILE = join(SCHEMA_DIR, 'rv-odt.deferred.json');
// IntegratedReference ONLY. Do not extend to other components: Vincent's decision is pending.
const DEFERRED_TYPES = ['IntegratedReference'];
export const DESCRIPTIONS_FILE = join(SCHEMA_DIR, 'rv-odt.descriptions.json');

//! Strips every `description` keyword; returns the stripped copy and the path -> description map.
export function splitOdt(doc) {
  const descriptions = {};
  const ui = {};
  const walk = (node, path, inNameMap, isProperty = false) => {
    if (Array.isArray(node)) return node.map((v, i) => walk(v, [...path, String(i)], false));
    if (node === null || typeof node !== 'object') return node;
    if (isProperty) {
      const label = `${path[1]}.${path.slice(3).join('.')}`;
      if ('advanced' in node && node.advanced !== true)
        throw new Error(`${label}: advanced must be exactly true`);
      if (node.advanced === true && 'group' in node)
        throw new Error(`${label}: advanced and group are mutually exclusive`);
      if (typeof node.group === 'string' && node.group.trim().toLowerCase() === 'advanced')
        throw new Error(`${label}: group name Advanced is reserved`);
    }
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (!inNameMap && key === 'description' && typeof value === 'string') {
        descriptions[path.join('/')] = value;
        continue;
      }
      if (isProperty && key === 'group' && typeof value === 'string') {
        if (value.length) (ui[path.join('/')] ??= {}).group = value;
        continue;
      }
      if ((isProperty && (key === 'advanced' || key === 'visibleWhen' || key === 'unsetValue') && value !== undefined)
        || (path.length === 2 && path[0] === '$defs' && key === 'rules' && Array.isArray(value))) {
        (ui[path.join('/')] ??= {})[key] = value;
        continue;
      }
      out[key] = walk(value, [...path, key], key === 'properties' || key === '$defs',
        inNameMap && path[path.length - 1] === 'properties');
    }
    return out;
  };
  const structure = walk(doc, [], false);
  // Loading gates are derived from rules, never maintained as a second field index.
  const operandFields = operand => typeof operand === 'string' ? [operand]
    : typeof operand === 'number' ? [] : (operand.mul ?? operand.add).flatMap(operandFields);
  const conditionFields = condition => 'field' in condition ? [condition.field]
    : 'not' in condition ? conditionFields(condition.not)
      : (condition.all ?? condition.any).flatMap(conditionFields);
  for (const [type, def] of Object.entries(doc.$defs ?? {})) {
    for (const rule of def.rules ?? []) {
      const fields = rule.rule === 'anySet' ? rule.fields
        : [...operandFields(rule.left), ...operandFields(rule.right)];
      for (const field of [...fields, ...(rule.when ? conditionFields(rule.when) : [])]) {
        const property = structure.$defs[type].properties?.[field];
        if (property) property.hasRules = true;
      }
    }
  }
  return { structure, descriptions, ui };
}

//! The four generated files as the exact text they must have on disk.
export function renderOdtSplit(sourceText = readFileSync(SOURCE_FILE, 'utf8')) {
  const { structure, descriptions, ui } = splitOdt(JSON.parse(sourceText));
  const deferred = {};
  for (const type of DEFERRED_TYPES) if (structure.$defs?.[type]) {
    deferred[type] = structure.$defs[type];
    delete structure.$defs[type];
  }
  return {
    structure: JSON.stringify(structure) + '\n',
    descriptions: JSON.stringify(descriptions) + '\n',
    ui: JSON.stringify(ui) + '\n',
    deferred: JSON.stringify(deferred) + '\n',
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = renderOdtSplit();
  if (process.argv.includes('--check')) {
    const stale = [[STRUCTURE_FILE, out.structure], [DESCRIPTIONS_FILE, out.descriptions], [UI_FILE, out.ui], [DEFERRED_FILE, out.deferred]]
      .filter(([f, text]) => !existsSync(f) || readFileSync(f, 'utf8').replace(/\r\n/g, '\n') !== text);
    if (stale.length) {
      console.error(`stale: ${stale.map(([f]) => f).join(', ')} - run: npm run gen:odt-split`);
      process.exit(1);
    }
  } else {
    writeFileSync(STRUCTURE_FILE, out.structure);
    writeFileSync(DESCRIPTIONS_FILE, out.descriptions);
    writeFileSync(UI_FILE, out.ui);
    writeFileSync(DEFERRED_FILE, out.deferred);
    console.log(`wrote ${STRUCTURE_FILE} (${out.structure.length} B), ${DESCRIPTIONS_FILE} (${out.descriptions.length} B), ${UI_FILE} (${out.ui.length} B), ${DEFERRED_FILE} (${out.deferred.length} B)`);
  }
}
