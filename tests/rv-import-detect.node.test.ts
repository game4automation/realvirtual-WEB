// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { readFileSync } from 'node:fs';
import { expect, it, afterEach, vi } from 'vitest';
import { ImportFormatRegistry, importFormatRegistry } from '../src/core/import/rv-import-formats';
import { importExtensionOf } from '../src/core/import/rv-import-format-list';
import { detectImportFormat, detectImportFile } from '../src/core/import/rv-import-detect';
const r = new ImportFormatRegistry();
r.declare('fixture', [
  { id: 'solidworks', label: 'SW', extensions: ['sldprt', 'sldasm'] },
  { id: 'parasolid', label: 'XT', extensions: ['x_t', 'x_b', 'xmt_txt', 'xmt_bin'] },
  { id: 'nx', label: 'NX', extensions: ['prt'], sniff: 'body', signatures: [{ offset: 0, ascii: 'SPLMSSTR' }, { offset: 0, hex: 'D0CF11E0A1B11AE1' }], foreign: [{ label: 'Creo', signatures: [{ offset: 0, ascii: '#UGC:' }], refusal: 'Creo: please export STEP.' }] },
  { id: 'glb', label: 'GLB', extensions: ['glb'], signatures: [{ offset: 0, ascii: 'glTF' }] },
]);
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/import-heads/heads.json', import.meta.url), 'utf8')).heads as { name: string; format: string; hex: string }[];
it.each(fixtures)('detects measured header $name', f => {
  const result = detectImportFormat(f.name.toUpperCase(), new Uint8Array(Buffer.from(f.hex, 'hex')), r);
  if (f.format === 'creo') expect(result).toMatchObject({ kind: 'refused', label: 'Creo' });
  else if (f.format === 'step') expect(result.kind).toBe('unknown');
  else expect(result).toMatchObject({ kind: 'format', formatId: f.format });
});
it.each(['x_t', 'x_b', 'xmt_txt', 'xmt_bin'])('accepts signatureless %s', ext => {
  expect(detectImportFormat(`a.${ext}`, new Uint8Array(), r)).toMatchObject({ kind: 'format', formatId: 'parasolid' });
});
it('handles truncated, empty and unknown heads and numeric revisions', () => {
  expect(detectImportFormat('a.prt', new Uint8Array([83]), r).kind).toBe('ambiguous');
  expect(detectImportFormat('a.glb', new Uint8Array(), r).kind).toBe('unknown');
  expect(detectImportFormat('a.xyz', new Uint8Array(), r).kind).toBe('unknown');
  expect(importExtensionOf('a.prt.12')).toBe('prt');
  expect(importExtensionOf('a.asm.3')).toBe('asm');
  expect(importExtensionOf('a.glb.3')).toBe('3');
});
it('keeps competing signatures ambiguous and foreign refusals take precedence', () => {
  const registry = new ImportFormatRegistry();
  const f = { label: 'A', extensions: ['a'], signatures: [{ offset: 0, ascii: 'abc' }] };
  registry.declare('a', [{ ...f, id: 'a' }, { ...f, id: 'b' }]);
  expect(detectImportFormat('x.a', new TextEncoder().encode('abc'), registry).kind).toBe('ambiguous');
  registry.declare('a', [{ ...f, id: 'a', foreign: [{ label: 'Foreign', refusal: 'Export STEP.', signatures: f.signatures }] }]);
  expect(detectImportFormat('x.a', new TextEncoder().encode('abc'), registry).kind).toBe('refused');
});
afterEach(() => importFormatRegistry.removeOwner('fixture'));
it('reads only the first 4096 bytes', async () => {
  const file = new File([new Uint8Array(8192)], 'a.prt');
  const slice = vi.spyOn(file, 'slice');
  await detectImportFile(file);
  expect(slice).toHaveBeenCalledExactlyOnceWith(0, 4096);
});
