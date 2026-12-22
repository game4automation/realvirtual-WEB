// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { stringConstraintRejection } from '../../src/core/engine/rv-string-constraints.mjs';
import { buildStringConstraintIndex } from '../../src/core/engine/rv-string-constraint-index.mjs';

const index = buildStringConstraintIndex(JSON.parse(readFileSync(new URL('../../schema/v1/rv-odt.json', import.meta.url), 'utf8')));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const read = (record, field) => {
  for (const key of [field.name, ...field.aliases]) if (Object.hasOwn(record, key)) return record[key];
};

/** Read only the GLB header and first JSON chunk; geometry stays opaque. */
export function readGlbJson(buffer) {
  const bytes = Buffer.from(buffer);
  if (bytes.length < 20 || bytes.readUInt32LE(0) !== 0x46546c67 || bytes.readUInt32LE(4) !== 2
    || bytes.readUInt32LE(8) !== bytes.length || bytes.readUInt32LE(16) !== 0x4e4f534a) {
    throw new Error('Invalid GLB header or first JSON chunk');
  }
  const length = bytes.readUInt32LE(12);
  if (length % 4 || length > bytes.length - 20) throw new Error('Invalid GLB JSON chunk length');
  return JSON.parse(bytes.toString('utf8', 20, 20 + length));
}

/** Inspect stored values and patch values without merging, defaulting or mutating. */
export function checkSchemaValues(json, file = '<memory>') {
  const findings = [];
  const components = (rv, node, source) => {
    if (!object(rv)) return;
    for (const [component, data] of Object.entries(rv)) {
      const shape = index.get(component.replace(/_\d+$/, ''));
      if (!shape || !object(data)) continue;
      const check = (record, field, prefix = '') => {
        const value = read(record, field);
        if (typeof value !== 'string') return;
        const reason = stringConstraintRejection(field, value);
        if (reason) findings.push({ file, node, source, component, field: prefix + field.name, value, reason });
      };
      for (const field of shape.fields) check(data, field);
      for (const list of shape.lists) {
        const items = read(data, list);
        if (Array.isArray(items)) items.forEach((item, i) => {
          if (object(item)) for (const field of list.itemFields) check(item, field, `${list.name}[${i}].`);
        });
      }
    }
  };
  (json.nodes ?? []).forEach((node, i) => {
    const label = `${node.name ?? '<unnamed>'} [${i}]`;
    const rv = node.extras?.realvirtual;
    components(rv, label, 'extras.realvirtual');
    const overrides = rv?.AssetOverrides;
    for (const kind of ['byAddress', 'byNodeId', 'byPath']) {
      if (!object(overrides?.[kind])) continue;
      for (const [address, patch] of Object.entries(overrides[kind])) {
        components(patch, label, `AssetOverrides.${kind}[${JSON.stringify(address)}]`);
      }
    }
  });
  return findings;
}

export function assertNoSchemaValueViolations(json, label) {
  const findings = checkSchemaValues(json, label);
  if (findings.length) throw new Error(`Schema value violations:\n${findings.map(f => JSON.stringify(f)).join('\n')}`);
}

/** Shared by the CLI and repository guards. Missing roots and malformed GLBs fail closed. */
export function scanGlbSchemaValues(roots) {
  const files = new Set();
  const visit = path => {
    if (statSync(path).isDirectory()) {
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || ['node_modules', 'dist', '.git'].includes(entry.name)) continue;
        visit(join(path, entry.name));
      }
    } else if (/\.glb$/i.test(path)) files.add(path);
  };
  for (const root of roots) visit(resolve(root));
  const findings = [];
  const errors = [];
  const encrypted = [];
  for (const file of [...files].sort()) {
    const bytes = readFileSync(file);
    // RVE1 is the encrypted share container: its extras are not inspectable by design (a format, not an exception list).
    if (bytes.subarray(0, 4).toString('latin1') === 'RVE1') { encrypted.push(file); continue; }
    try { findings.push(...checkSchemaValues(readGlbJson(bytes), file)); }
    catch (error) { errors.push({ file, reason: error.message }); }
  }
  return { checked: files.size - encrypted.length, encrypted, findings, errors };
}
