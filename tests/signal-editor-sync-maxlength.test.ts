// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import type { RvAssetOp } from '../src/core/ops/rv-unified-ops';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { traverseAndRegister } from '../src/core/engine/rv-scene-loader';
import { fwd, inv, head, makeSyncFixture, node } from './helpers/signal-sync-fixture';

const path = 'Asset/Code';
const fields = (MaxLength = 0) => ({ Name: 'Code', Status: { Value: 'abcdefgh' }, MaxLength });
const build = (limit = 0) => makeSyncFixture(root => node('Code', root, { PLCOutputText: fields(limit) }));
const edit = (value: number, prev: number): RvAssetOp => ({
  ...head(), kind: 'setField', nodePath: path, componentType: 'PLCOutputText', fieldName: 'MaxLength', value, prev,
});

describe('MaxLength editor runtime sync', () => {
  it('clamps immediately on an unchanged identity, including the force pin; undo lifts the limit and redo restores it', async () => {
    const f = build();
    const limits = vi.spyOn(f.store, 'setTextLimit');
    f.store.forceSignal('Code', 'abcdefgh');
    const op = edit(4, 0);
    await fwd(f, op);
    expect(limits).toHaveBeenLastCalledWith('Code', 4);
    expect(f.store.getText('Code')).toBe('abcd');
    expect(f.store.getForcedValue('Code')).toBe('abcd');
    await inv(f, op);
    expect(limits).toHaveBeenLastCalledWith('Code', 0);
    f.store.forceSignal('Code', 'abcdefgh');
    expect(f.store.getText('Code')).toBe('abcdefgh');
    await fwd(f, op);
    expect(f.store.getText('Code')).toBe('abcd');
    expect(f.store.getForcedValue('Code')).toBe('abcd');
  });

  it('removing MaxLength lifts the limit; undo and redo update it again', async () => {
    const f = build(4);
    const op: RvAssetOp = { ...head(), kind: 'unsetField', nodePath: path, componentType: 'PLCOutputText', fieldName: 'MaxLength', prev: 4 };
    await fwd(f, op);
    f.store.set('Code', 'abcdefgh');
    expect(f.store.getText('Code')).toBe('abcdefgh');
    await inv(f, op);
    expect(f.store.getText('Code')).toBe('abcd');
    await fwd(f, op);
    f.store.set('Code', 'abcdefgh');
    expect(f.store.getText('Code')).toBe('abcdefgh');
  });

  it('an announced signal rename retains value, force and limit through undo and redo', async () => {
    const f = build(4);
    f.store.forceSignal('Code', 'wxyz');
    const op: RvAssetOp = { ...head(), kind: 'setField', nodePath: path, componentType: 'PLCOutputText', fieldName: 'Name', value: 'Recipe', prev: 'Code' };
    f.store.beginRename('Code', 'Recipe');
    await fwd(f, op);
    f.store.endRename('Code', 'Recipe');
    expect(f.store.get('Code')).toBeUndefined();
    expect(f.store.getForcedValue('Recipe')).toBe('wxyz');
    f.store.forceSignal('Recipe', 'abcdefgh');
    expect(f.store.getText('Recipe')).toBe('abcd');
    f.store.beginRename('Recipe', 'Code');
    await inv(f, op);
    f.store.endRename('Recipe', 'Code');
    expect(f.store.getForcedValue('Code')).toBe('abcd');
    f.store.beginRename('Code', 'Recipe');
    await fwd(f, op);
    f.store.endRename('Code', 'Recipe');
    f.store.forceSignal('Recipe', '123456');
    expect(f.store.getText('Recipe')).toBe('1234');
  });

  it('removing a model component lifts the limit on an interface-owned signal; restoring reapplies it', async () => {
    const f = build(4);
    f.store.registerSignalProvider({ interfaceId: 'plc', signal: 'Code' }, true);
    const op: RvAssetOp = { ...head(), kind: 'removeComponent', nodePath: path, componentType: 'PLCOutputText', prevFields: fields(4) };
    await fwd(f, op);
    f.store.set('Code', 'abcdefgh');
    expect(f.store.getText('Code')).toBe('abcdefgh');
    await inv(f, op);
    expect(f.store.getText('Code')).toBe('abcd');
    await fwd(f, op);
    f.store.set('Code', 'abcdefgh');
    expect(f.store.getText('Code')).toBe('abcdefgh');
  });

  it('node rename retains the limit, and deleting/restoring the node lifts/reapplies it', async () => {
    const f = build(4);
    f.store.registerSignalProvider({ interfaceId: 'plc', signal: 'Code' }, true);
    const rename: RvAssetOp = { ...head(), kind: 'renameNode', nodePath: path, name: 'Recipe', prevName: 'Code' };
    await fwd(f, rename);
    f.store.set('Code', '123456');
    expect(f.store.getPath('Code')).toBe('Asset/Recipe');
    expect(f.store.getText('Code')).toBe('1234');
    await inv(f, rename);
    expect(f.store.getPath('Code')).toBe(path);
    const remove: RvAssetOp = { ...head(), kind: 'deleteNode', nodePath: path };
    await fwd(f, remove);
    f.store.set('Code', '123456');
    expect(f.store.getText('Code')).toBe('123456');
    await inv(f, remove);
    expect(f.store.getText('Code')).toBe('1234');
    await fwd(f, remove);
    f.store.set('Code', '123456');
    expect(f.store.getText('Code')).toBe('123456');
  });

  it('reload applies the authored limit to a fresh store and clears limits on store reuse', async () => {
    const f = build();
    await fwd(f, edit(3, 0));
    const store = new SignalStore();
    traverseAndRegister(f.root, new NodeRegistry(), store, new Map());
    expect(store.getText('Code')).toBe('abc');
    store.set('Code', '123456');
    expect(store.getText('Code')).toBe('123');
    await inv(f, edit(3, 0));
    store.clear();
    traverseAndRegister(f.root, new NodeRegistry(), store, new Map());
    expect(store.getText('Code')).toBe('abcdefgh');
  });
});
