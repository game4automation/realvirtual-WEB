// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Object3D } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MUDataStore, createMUDataHooks, MU_DATA_MAX_FIELDS } from '../src/core/engine/rv-mu-data';
import { declareMUDataField, readMUData, subscribeMUDataChanges, writeMUData } from '../src/core/engine/rv-mu-data-doc-access';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';

const stores: MUDataStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.clear(); clearAllProblems(); });
function store(): MUDataStore { const result = new MUDataStore(); stores.push(result); return result; }

describe('MU runtime field declarations', () => {
  it('declares fields without a component and initializes logical MUs without a template', () => {
    const target = store(); const handle = { active: true, store: target };
    expect(declareMUDataField(handle, 'Variant_Kind', 'Text', 'base', 'variant runtime')).toBe(true);
    const hooks = createMUDataHooks(target, () => undefined);
    const node = new Object3D();
    hooks.onLogicalSpawn!({ id: 0, node, isInstanced: false, logicalLifecycleEnded: false }, node);
    expect(readMUData(handle, 0, 'Variant_Kind')).toBe('base');
    expect(target.fields(0)).toEqual([{ Name: 'Variant_Kind', Type: 'Text', Default: 'base', ShowOnLabel: false }]);
    hooks.onSimReset!();
    hooks.onLogicalSpawn!({ id: 0, node, isInstanced: false, logicalLifecycleEnded: false }, node);
    expect(target.get(0, 'Variant_Kind')).toBe('base');
  });

  it('applies declarations to existing MUs and repeated declarations preserve live data and metadata', () => {
    const target = store(); target.initialize(0, { Fields: [] });
    expect(target.declareField('Code', 'Text', 'initial', 'runtime')).toBe(true);
    expect(target.get(0, 'Code')).toBe('initial');
    target.set(0, 'Code', 'live', 'writer');
    const fields = target.fields(0); const membership = vi.fn(); target.onMembershipChange(membership);
    expect(target.declareField('Code', 'Text', 'initial', 'runtime')).toBe(true);
    expect(target.fields(0)).toBe(fields); expect(target.get(0, 'Code')).toBe('live');
    expect(membership).not.toHaveBeenCalled(); expect(getProblems()).toEqual([]);
    target.initialize(1, { Fields: [] }); expect(target.get(1, 'Code')).toBe('initial');
  });

  it('rejects type conflicts with an actionable, deduplicated store problem and no mutation', () => {
    const target = store(); target.declareField('Code', 'Text', 'initial', 'first origin'); target.initialize(0, { Fields: [] });
    const before = target.snapshot(); const changed = vi.fn(); target.onDocumentChange(changed);
    for (let i = 0; i < 2; i++) expect(target.declareField('Code', 'Int', 0, 'second origin')).toBe(false);
    expect(getProblems()).toMatchObject([{ code: 'mu-data-field-type-conflict', severity: 'warning' }]);
    expect(getProblems()[0].detail).toContain('first origin'); expect(getProblems()[0].detail).toContain('second origin');
    expect(target.snapshot()).toEqual(before); expect(changed).not.toHaveBeenCalled();
    target.clear(); expect(getProblems()).toEqual([]);
  });

  it('rejects a conflict with a component field without partially declaring on other MUs', () => {
    const target = store(); target.initialize(0, { Fields: [] });
    target.initialize(1, { Fields: [{ Name: 'Code', Type: 'Int', Default: 1, ShowOnLabel: true }] });
    const before = target.snapshot();
    expect(target.declareField('Code', 'Text', 'default', 'runtime')).toBe(false);
    expect(target.snapshot()).toEqual(before); expect(target.fields(0)).toEqual([]);
    expect(getProblems()[0].code).toBe('mu-data-field-type-conflict');
    target.initialize(2, { Fields: [] }); expect(target.fields(2)).toEqual([]);
  });

  it('counts runtime and component declarations against the same field limit', () => {
    const target = store();
    for (let i = 0; i < MU_DATA_MAX_FIELDS; i++) expect(target.declareField(`F${i}`, 'Bool', false, 'runtime')).toBe(true);
    expect(target.declareField('Extra', 'Bool', false, 'runtime')).toBe(false);
    expect(target.initialize(0, { Fields: [] })).toBe(true);
    expect(target.fields(0)).toHaveLength(MU_DATA_MAX_FIELDS);
    const mixed = store();
    mixed.initialize(0, { Fields: Array.from({ length: MU_DATA_MAX_FIELDS }, (_, i) => ({ Name: `C${i}`, Type: 'Int', Default: 0, ShowOnLabel: false })) });
    expect(mixed.declareField('Extra', 'Text', '', 'runtime')).toBe(false);
    expect(mixed.fields(0)).toHaveLength(MU_DATA_MAX_FIELDS);
    expect(getProblems().some(p => p.code === 'mu-data-invalid-fields')).toBe(true);
  });

  it('reads, writes and synchronously reports a declared text field through the public seam', () => {
    const target = store(); const handle = { active: true, store: target };
    declareMUDataField(handle, 'Variant_Key', 'Text', null, 'runtime'); target.initialize(0, { Fields: [] });
    expect(readMUData(handle, 0, 'Variant_Key')).toBeUndefined();
    const log: unknown[] = [];
    const off = subscribeMUDataChanges(handle, event => log.push([event, readMUData(handle, 0, 'Variant_Key')]));
    writeMUData(handle, 0, 'Variant_Key', 'configured', 'runtime writer');
    writeMUData(handle, 0, ['Variant_Key'], 'configured', 'runtime writer');
    expect(log).toEqual([
      [{ id: 0, path: ['Variant_Key'], changed: true, writer: 'runtime writer' }, 'configured'],
      [{ id: 0, path: ['Variant_Key'], changed: false, writer: 'runtime writer' }, 'configured'],
    ]);
    off();
    expect(target.set(0, 'Variant_Key', 1, 'writer')).toBe(false);
    expect(target.get(0, 'Variant_Key')).toBe('configured');
  });

  it('keeps engine declarations isolated and retains component type checks', () => {
    const first = store(); const second = store();
    expect(first.declareField('Value', 'Text', '', 'first')).toBe(true);
    expect(second.declareField('Value', 'Int', 0, 'second')).toBe(true);
    expect(first.initialize(0, { Fields: [{ Name: 'Value', Type: 'Bool', Default: false, ShowOnLabel: true }] })).toBe(false);
    expect(second.initialize(0, { Fields: [] })).toBe(true);
    expect(second.get(0, 'Value')).toBe(0);
  });
});
