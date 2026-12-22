// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { MUDataStore, RVMUData, createMUDataHooks } from '../src/core/engine/rv-mu-data';
import { applySchema } from '../src/core/engine/rv-component-registry';
import { canonicalMuDataText, MU_DATA_TOTAL_MAX_BYTES, type MUDataDocumentConfig } from '../src/core/engine/rv-mu-data-doc-types';
import { getIgnoredFields, printParitySummary, resetParityValidator, validateExtras } from '../src/core/engine/rv-extras-validator';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';

const stores: MUDataStore[] = [], components: RVMUData[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.clear();
  for (const component of components.splice(0)) component.dispose();
  clearAllProblems();
});
function store(): MUDataStore { const result = new MUDataStore(); stores.push(result); return result; }
function component(extras: MUDataDocumentConfig): RVMUData {
  const result = new RVMUData(new Object3D()); components.push(result);
  result.node.userData.realvirtual = { MUData: extras };
  applySchema(result as unknown as Record<string, unknown>, RVMUData.schema, { ...extras });
  result.reapplyConfig();
  return result;
}

describe('MU data authored start documents', () => {
  it('restores an old snapshot containing schemaText and never writes it back', () => {
    const target = store();
    const snapshot = [{ id: 1, canonical: '{"value":3}', fields: [],
      schemaText: '{"properties":{"value":{"type":"string"}}}' }];
    target.restore(snapshot);
    expect(target.get(1, 'value')).toBe(3);
    expect(target.set(1, 'value', false)).toBe(true);
    expect(target.snapshot()[0]).not.toHaveProperty('schemaText');
    expect(getProblems()).toEqual([]);
  });

  it('loads document properties and ignores an old Schema without changing authored extras', () => {
    const extras = { Fields: [], Data: ' { "order": {"id":"A"} } ', Schema: '{"properties":{"order":{"type":"number"}}}', LabelPaths: ['order.id'] };
    const before = JSON.stringify(extras);
    const template = component(extras);
    expect(template.Data).toBe(extras.Data); expect(template).not.toHaveProperty('Schema'); expect(template.LabelPaths).toEqual(extras.LabelPaths);
    const target = store();
    expect(target.initialize(1, template)).toBe(true);
    expect(target.get(1, [])).toEqual({ order: { id: 'A' } });
    expect(target.labelPaths(1)).toEqual([['order', 'id']]);
    expect(JSON.stringify(extras)).toBe(before);
    expect(getProblems()).toEqual([]);
    expect(target.set(1, 'order.id', false)).toBe(true);
    expect(target.get(1, 'order.id')).toBe(false);
    expect(getProblems()).toEqual([]);
  });

  it('merges Data before Fields, reports duplicates and preserves unset defaults and legacy types', () => {
    const config: MUDataDocumentConfig = { Data: '{"Code":"json","unset":1,"order":{"id":"A"}}', Fields: [
      { Name: 'Code', Type: 'Text', Default: 'field', ShowOnLabel: true },
      { Name: 'unset', Type: 'Int', Default: null, ShowOnLabel: false },
      { Name: 'OK', Type: 'Bool', Default: false, ShowOnLabel: false },
    ] };
    const before = JSON.stringify(config), target = store();
    expect(target.initialize(1, config)).toBe(true);
    expect(target.get(1, [])).toEqual({ Code: 'field', OK: false, order: { id: 'A' } });
    expect(target.has(1, ['unset'])).toBe(false);
    expect(getProblems().some(p => p.code === 'mu-data-invalid-fields' && p.detail?.includes('both declare'))).toBe(true);
    expect(target.set(1, 'Code', 1)).toBe(false);
    expect(target.set(1, ['order', 'id'], 'B')).toBe(true);
    expect(JSON.stringify(config)).toBe(before);
  });

  it.each(['{broken', '[]', 'null', '"text"', '42'])('starts invalid Data %s with {} and preserves the text', Data => {
    const extras = { Fields: [], Data }, before = JSON.stringify(extras);
    const template = component(extras), target = store(), changed = vi.fn(); target.onDocumentChange(changed);
    expect(target.initialize(1, template)).toBe(true);
    expect(target.get(1, [])).toEqual({});
    expect(template.Data).toBe(Data); expect(JSON.stringify(extras)).toBe(before);
    expect(getProblems().some(p => p.code === 'mu-data-path')).toBe(true);
    expect(changed).not.toHaveBeenCalled();
  });

  it.each([
    { text: 'x'.repeat(257) },
    { list: Array(257).fill(0) },
    { a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } },
    { list: Array(16).fill('x'.repeat(256)) },
  ])('rejects a start document that exceeds a limit without rewriting it', document => {
    const Data = JSON.stringify(document), config = { Fields: [], Data }, target = store();
    expect(target.initialize(1, config)).toBe(true);
    expect(target.get(1, [])).toEqual({});
    expect(config.Data).toBe(Data);
    expect(getProblems()).toMatchObject([{ code: 'mu-data-limit', severity: 'warning' }]);
    target.delete(1); expect(getProblems()).toEqual([]);
  });

  it('checks the byte limit after merging otherwise valid Data and Fields', () => {
    const target = store();
    const Data = JSON.stringify({ a: Array(15).fill('x'.repeat(256)), b: 'x'.repeat(197) });
    expect(target.initialize(1, { Data, Fields: [{ Name: 'Extra', Type: 'Bool', Default: true, ShowOnLabel: false }] })).toBe(true);
    expect(target.get(1, [])).toEqual({});
    expect(getProblems().some(p => p.code === 'mu-data-limit')).toBe(true);
  });

  it('rejects prototype keys in Data without affecting Object.prototype', () => {
    const target = store();
    const config = { Fields: [], Data: '{"__proto__":{"polluted":true}}' };
    expect(target.initialize(1, config)).toBe(true);
    expect(target.get(1, [])).toEqual({});
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
    expect(config.Data).toBe('{"__proto__":{"polluted":true}}');
    expect(getProblems()).toMatchObject([{ code: 'mu-data-path' }]);
  });

  it('warns on the aggregate loading budget while continuing to load documents', () => {
    const target = store(), document = { payload: Array(15).fill('x'.repeat(256)) };
    const encoded = canonicalMuDataText(document);
    if (!encoded.ok) throw new Error(encoded.reason);
    const config = { Fields: [], Data: encoded.text };
    const count = Math.floor(MU_DATA_TOTAL_MAX_BYTES / encoded.bytes);
    for (let id = 0; id < count; id++) expect(target.initialize(id, config)).toBe(true);
    expect(getProblems()).toEqual([]);
    expect(target.initialize(count, config)).toBe(true);
    expect(getProblems()).toMatchObject([{ code: 'mu-data-limit', severity: 'warning' }]);
    expect(target.get(count, [])).toEqual(document);
    target.delete(count); expect(getProblems()).toEqual([]);
  });

  it('retains legacy Fields-only loading, defaults, independent spawns and reset hooks', () => {
    const extras = { Fields: [{ Name: 'Code', Type: 'Text' as const, Default: 'old', ShowOnLabel: true }] };
    const before = JSON.stringify(extras), template = component(extras), target = store();
    expect(template.Data).toBe('{}'); expect(template).not.toHaveProperty('Schema'); expect(template.LabelPaths).toEqual([]);
    const hooks = createMUDataHooks(target, () => template);
    const mu = (id: number) => ({ id, node: new Object3D(), isInstanced: false, logicalLifecycleEnded: false });
    hooks.onLogicalSpawn!(mu(1), template.node); hooks.onLogicalSpawn!(mu(2), template.node);
    expect(target.set(1, 'Code', 'changed')).toBe(true);
    expect(target.get(2, 'Code')).toBe('old');
    hooks.onSimReset!(); expect(target.size).toBe(0);
    hooks.onLogicalSpawn!(mu(1), template.node); expect(target.get(1, 'Code')).toBe('old');
    expect(JSON.stringify(extras)).toBe(before);
    expect(getProblems()).toEqual([]);
  });

  it('retains rejection of oversized legacy Fields-only defaults', () => {
    const target = store();
    expect(target.initialize(1, { Fields: Array.from({ length: 16 }, (_, index) => ({
      Name: `Field${index}`, Type: 'Text' as const, Default: 'x'.repeat(256), ShowOnLabel: false,
    })) })).toBe(false);
    expect(target.size).toBe(0);
    expect(getProblems()).toMatchObject([{ code: 'mu-data-limit' }]);
  });

  it('loads at most six valid label paths and reports invalid paths without changing authored values', () => {
    const target = store();
    const valid = ['a', 'a.b', 'a[0]', '["spaced key"]', '', 'a["quoted.key"]'];
    expect(target.initialize(1, { Fields: [], LabelPaths: valid })).toBe(true);
    expect(target.labelPaths(1)).toHaveLength(6); expect(getProblems()).toEqual([]);
    const invalid = ['a..b', '__proto__.x', 'a[-1]'];
    expect(target.initialize(2, { Fields: [], LabelPaths: invalid })).toBe(true);
    expect(target.labelPaths(2)).toEqual([]); expect(invalid).toEqual(['a..b', '__proto__.x', 'a[-1]']);
    expect(getProblems().some(p => p.code === 'mu-data-path')).toBe(true);
    expect(target.initialize(3, { Fields: [], LabelPaths: [...valid, 'seventh'] })).toBe(true);
    expect(target.labelPaths(3)).toEqual([]);
    expect(getProblems().some(p => p.code === 'mu-data-limit')).toBe(true);
  });

  it('clears component load problems on reapply and disposal', () => {
    const template = component({ Fields: [], Data: '{', LabelPaths: ['a..b'] });
    expect(getProblems().map(p => p.code)).toEqual(expect.arrayContaining(['mu-data-path']));
    template.Data = '{}'; template.LabelPaths = []; template.reapplyConfig();
    expect(getProblems()).toEqual([]);
    template.Data = '{'; template.reapplyConfig(); expect(getProblems()).not.toEqual([]);
    template.dispose(); expect(getProblems()).toEqual([]);
  });
});

it('silently ignores retired MUData Schema in the extras validator', () => {
  resetParityValidator();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(getIgnoredFields('MUData')).toContain('Schema');
    validateExtras('MUData', { Schema: '{broken' });
    printParitySummary();
    expect(warn).not.toHaveBeenCalled(); expect(getProblems()).toEqual([]);
  } finally { warn.mockRestore(); resetParityValidator(); }
});
