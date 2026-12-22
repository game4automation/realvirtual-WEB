// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { assertNoSchemaValueViolations, checkSchemaValues, readGlbJson, scanGlbSchemaValues } from '../scripts/lib/rv-schema-value-check.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const invalid = { MUData_2: { Fields: [{ Name: '1bad' }] } };
function glb(json: object): Buffer {
  const text = Buffer.from(JSON.stringify(json));
  const length = Math.ceil(text.length / 4) * 4;
  const bytes = Buffer.alloc(20 + length, 0x20);
  bytes.writeUInt32LE(0x46546c67, 0);
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(length, 12);
  bytes.writeUInt32LE(0x4e4f534a, 16);
  text.copy(bytes, 20);
  return bytes;
}
const documentOf = (rv: object) => ({ asset: { version: '2.0' }, nodes: [{ name: 'Fixture', extras: { realvirtual: rv } }] });

describe('GLB schema value guard', () => {
  it('checks every shipped WEB GLB without exceptions', () => {
    const result = scanGlbSchemaValues(['public', 'tests', 'schema'].map(p => join(root, p)));
    expect(result.checked).toBeGreaterThan(0);
    expect(result.findings).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.encrypted.every(file => /\.rve\.glb$/.test(file))).toBe(true);
  });
  it('reads node violations from an in-memory GLB and preserves values', () => {
    const json = readGlbJson(glb(documentOf(invalid)));
    const before = JSON.stringify(json);
    expect(checkSchemaValues(json, 'fixture.glb')).toEqual([expect.objectContaining({
      file: 'fixture.glb', node: 'Fixture [0]', component: 'MUData_2', field: 'Fields[0].Name', value: '1bad',
      reason: 'Starts with a letter or underscore, then letters, digits or underscores',
    })]);
    expect(JSON.stringify(json)).toBe(before);
  });
  it.each(['byAddress', 'byNodeId', 'byPath'])('checks %s patch values and permits deletions', kind => {
    const fixture = (patch: object) => readGlbJson(glb(documentOf({ AssetOverrides: { [kind]: { '#target': patch } } })));
    expect(checkSchemaValues(fixture(invalid))).toHaveLength(1);
    for (const patch of [{ MUData: null }, { MUData: { Fields: null } }, { MUData: { Fields: [{ Name: null }] } }]) {
      expect(checkSchemaValues(fixture(patch))).toEqual([]);
    }
  });
  it('ignores absent and non-string values', () => {
    for (const value of [null, 42, false, undefined]) {
      expect(checkSchemaValues(documentOf({ MUData: { Fields: [{ Name: value }] } }))).toEqual([]);
    }
  });
  it('throws through the same pre-write assertion used by build scripts', () => {
    expect(() => assertNoSchemaValueViolations(documentOf(invalid), 'build.glb'))
      .toThrow(/build.glb.*Fixture.*MUData_2.*Fields\[0\].Name.*1bad/);
    expect(() => assertNoSchemaValueViolations(documentOf({}), 'valid.glb')).not.toThrow();
  });
  it('returns CLI exit 1 for violations and 0 for valid GLBs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rv-schema-values-'));
    try {
      const path = join(dir, 'fixture.glb');
      for (const [rv, status] of [[invalid, 1], [{}, 0]] as const) {
        writeFileSync(path, glb(documentOf(rv)));
        const result = spawnSync(process.execPath, [join(root, 'scripts/check-glb-schema-values.mjs'), path], { encoding: 'utf8' });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr + result.stdout).toBe(status);
        expect(result.stdout).toContain('1 GLBs checked');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
