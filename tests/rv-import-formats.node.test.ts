// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { ImportFormatRegistry, importFormatRegistry } from '../src/core/import/rv-import-formats';
import { listImportFormats, candidatesFor } from '../src/core/import/rv-import-format-list';
import { ImportProviderRegistry, type CadImportProvider } from '../src/core/import/rv-import-provider';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { EventEmitter } from '../src/core/rv-events';
import type { RVViewer } from '../src/core/rv-viewer';
const format = { id: 'fixture', label: 'Fixture', extensions: ['fixture'] };
afterEach(() => { importFormatRegistry.removeOwner('fixture'); importFormatRegistry.removeOwner('provider:fixture'); vi.unstubAllGlobals(); });
it('declares without loading and restores declarations after enabling', () => {
  const viewer = new EventEmitter() as RVViewer;
  const loader = new FeatureLoader(viewer);
  const load = vi.fn();
  loader.define({ id: 'fixture', label: 'Fixture', origin: 'community', activation: [], importFormats: [format], load });
  expect(load).not.toHaveBeenCalled();
  expect(listImportFormats()).toContainEqual(expect.objectContaining(format));
  viewer.emit('plugins-changed', { id: 'fixture', kind: 'disabled' });
  expect(candidatesFor('fixture')).toEqual([]);
  viewer.emit('plugins-changed', { id: 'fixture', kind: 'enabled' });
  expect(candidatesFor('fixture')).toHaveLength(1);
});
it('replaces by owner and rejects another owner collision', () => {
  const r = new ImportFormatRegistry();
  r.declare('a', [format]); r.declare('b', [format]);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(r.raw()).toEqual([['a', [format]], ['b', [format]]]);
  expect(warn).not.toHaveBeenCalled();
  expect(listImportFormats(r)[0].owner).toBe('a');
  expect(warn).toHaveBeenCalledWith('[ImportFormats] Duplicate format: fixture');
  warn.mockRestore();
  r.declare('a', [format]); r.declare('a', [format]);
  expect(listImportFormats(r)).toHaveLength(1);
  r.declare('a', [{ ...format, id: 'replacement' }]);
  expect(listImportFormats(r).map(f => [f.id, f.owner])).toEqual([['replacement', 'a'], ['fixture', 'b']]);
  r.removeOwner('b');
  r.declare('a', []); expect(listImportFormats(r)).toEqual([]);
});
it('rejects invalid extensions and signatures', () => {
  const r = new ImportFormatRegistry();
  for (const extensions of [['.prt'], ['PRT'], ['']]) {
    r.declare('a', [{ ...format, extensions }]); expect(listImportFormats(r)).toEqual([]);
  }
  for (const signatures of [[{ offset: -1, ascii: 'x' }], [{ offset: 0, ascii: 'x', hex: '78' }], [{ offset: 0, hex: 'abc' }]]) {
    r.declare('a', [{ ...format, signatures }]); expect(listImportFormats(r)).toEqual([]);
  }
});
it('derives display stage from the gate or feature, never the declaration', () => {
  vi.stubGlobal('__RV_STAGES__', { a: 'development', 'fixture-gate': 'beta' });
  vi.stubGlobal('__RV_RELEASED_GATES__', ['fixture-gate']);
  const r = new ImportFormatRegistry();
  r.declare('a', [{ ...format, stage: 'stable' }]);
  expect(listImportFormats(r)[0].stage).toBe('development');
  r.declare('a', [{ ...format, gate: 'fixture-gate' }]);
  expect(listImportFormats(r)[0].stage).toBe('beta');
});
it('registers, lists formats, removes replacement and unregister declarations', () => {
  const r = new ImportProviderRegistry();
  const p = { id: 'fixture', importFormats: [format] } as unknown as CadImportProvider;
  r.register(p);
  expect(listImportFormats()).toContainEqual(expect.objectContaining({ ...format, owner: 'provider:fixture' }));
  expect(r.get('fixture')).toBe(p);
  r.register({ id: 'fixture' } as CadImportProvider);
  expect(candidatesFor('fixture')).toEqual([]);
  r.register(p); r.unregister('fixture');
  expect(candidatesFor('fixture')).toEqual([]);
});
it.each(['off', 'false', '0'])('honors kill switch %s', value => {
  vi.stubGlobal('localStorage', { getItem: () => value });
  const r = new ImportFormatRegistry();
  r.declare('a', [{ ...format, killSwitch: { key: 'switch', off: ['off', 'false', '0'] } }]);
  expect(listImportFormats(r)).toEqual([]);
});
it.each([{ gates: [] }, { gates: ['fixture-gate'] }])('uses release gates $gates', ({ gates }) => {
  vi.stubGlobal('__RV_RELEASED_GATES__', gates);
  const r = new ImportFormatRegistry();
  r.declare('a', [{ ...format, gate: 'fixture-gate' }]);
  expect(listImportFormats(r)).toHaveLength(gates.length);
});

it('evaluates kill switches and gates when listing without redeclaring', () => {
  const r = new ImportFormatRegistry();
  const getItem = vi.fn(() => 'off');
  vi.stubGlobal('localStorage', { getItem });
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  r.declare('a', [{ ...format, gate: 'fixture-gate', killSwitch: { key: 'switch', off: ['off'] } }]);
  expect(getItem).not.toHaveBeenCalled();
  expect(r.raw()).toHaveLength(1);
  expect(listImportFormats(r)).toEqual([]);
  vi.stubGlobal('__RV_RELEASED_GATES__', ['fixture-gate']);
  expect(listImportFormats(r)).toEqual([]);
  getItem.mockReturnValue('on');
  expect(candidatesFor('fixture', r)).toHaveLength(1);
  expect(getItem).toHaveBeenCalledWith('switch');
  getItem.mockImplementation(() => { throw new Error('Storage unavailable'); });
  expect(listImportFormats(r)).toHaveLength(1);
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  expect(listImportFormats(r)).toEqual([]);
});
