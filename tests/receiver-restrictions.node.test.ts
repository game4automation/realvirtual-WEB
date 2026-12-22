// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2563 F10/F11 — receiver restrictions: the pure resolver, the document-bound
 * state, the view-lock overlay (E1/E2), the RvDocument op backstop (E3) and the
 * generalised export flag (X1).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import {
  clearReceiverRestrictions, getReceiverRestrictions, isReceiverEditLocked, isReceiverExportLocked,
  NO_RECEIVER_RESTRICTIONS, provisionReceiverRestrictions, RECEIVER_EDIT_REFUSAL, receiverRestrictionsOf,
  setReceiverRestrictions, settleReceiverRestrictions, subscribeReceiverRestrictions,
} from '../src/core/share/rv-receiver-restrictions';
import {
  componentMutationRefusal, documentEditLockRefusal, getViewLockPolicy, setViewLockPolicy, subscribeViewLockPolicy,
} from '../src/core/rv-view-lock-policy';
import { CommandRegistry, type CommandImpl } from '../src/core/hmi/rv-command-registry';
import { isSharedModelExportLocked } from '../src/core/share/rv-share-store';
import { plcDeploy, plcDeployLockRefusal } from '../src/core/hmi/des-plc-commands';
import { VariantStore } from '../src/core/variants/rv-variant-store';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';

afterEach(() => clearReceiverRestrictions());

const settings = { ShareEditLocked: true, ShareExportLocked: true };

describe('receiverRestrictionsOf', () => {
  it('restricts only a receiver with the gate released and a literal true', () => {
    expect(receiverRestrictionsOf({ receiver: false, released: true, settings })).toBe(NO_RECEIVER_RESTRICTIONS);
    expect(receiverRestrictionsOf({ receiver: true, released: false, settings })).toBe(NO_RECEIVER_RESTRICTIONS);
    expect(receiverRestrictionsOf({ receiver: true, released: true, settings: null })).toBe(NO_RECEIVER_RESTRICTIONS);
    expect(receiverRestrictionsOf({ receiver: true, released: true, settings: { ShareEditLocked: 'true', ShareExportLocked: 1 } }))
      .toBe(NO_RECEIVER_RESTRICTIONS);
    expect(receiverRestrictionsOf({ receiver: true, released: true, settings: { ShareEditLocked: true } })).toEqual({ edit: true, export: false });
    expect(receiverRestrictionsOf({ receiver: true, released: true, settings: { ShareExportLocked: true } })).toEqual({ edit: false, export: true });
    expect(receiverRestrictionsOf({ receiver: true, released: true, settings })).toEqual({ edit: true, export: true });
  });
});

describe('owned by the logical open', () => {
  it('locks everything while a receiver loads, then settles to the model and never relaxes within the open', () => {
    provisionReceiverRestrictions(7);
    expect(getReceiverRestrictions()).toEqual({ edit: true, export: true });
    expect(settleReceiverRestrictions(7, { edit: false, export: true })).toEqual({ edit: false, export: true });
    // An internal reload without share provenance, or an edited ShareExportLocked, cannot relax it.
    expect(settleReceiverRestrictions(7, NO_RECEIVER_RESTRICTIONS)).toEqual({ edit: false, export: true });
    provisionReceiverRestrictions(7);
    expect(getReceiverRestrictions()).toEqual({ edit: false, export: true });
    expect(settleReceiverRestrictions(7, { edit: true, export: false })).toEqual({ edit: true, export: true });
    // A new open starts over.
    expect(settleReceiverRestrictions(8, NO_RECEIVER_RESTRICTIONS)).toBe(NO_RECEIVER_RESTRICTIONS);
  });
});

describe('document-bound state', () => {
  it('notifies only on a change and exposes both halves', () => {
    const listener = vi.fn(); const off = subscribeReceiverRestrictions(listener);
    setReceiverRestrictions({ edit: false, export: true });
    setReceiverRestrictions({ edit: false, export: true });
    expect(listener).toHaveBeenCalledTimes(1);
    expect([isReceiverEditLocked(), isReceiverExportLocked()]).toEqual([false, true]);
    clearReceiverRestrictions();
    expect(getReceiverRestrictions()).toBe(NO_RECEIVER_RESTRICTIONS);
    expect(listener).toHaveBeenCalledTimes(2); off();
  });
});

describe('E1/E2 view-lock overlay', () => {
  it('makes the inspector read-only and refuses mutations with the receiver sentence, then releases', () => {
    const listener = vi.fn(); const off = subscribeViewLockPolicy(listener);
    expect(componentMutationRefusal()).toBeNull();
    setReceiverRestrictions({ edit: true, export: false });
    expect(getViewLockPolicy().readOnlyInspector).toBe(true);
    expect(getViewLockPolicy()).toBe(getViewLockPolicy());
    expect(componentMutationRefusal()).toBe(RECEIVER_EDIT_REFUSAL);
    expect(documentEditLockRefusal()).toBe(RECEIVER_EDIT_REFUSAL);
    expect(listener).toHaveBeenCalledTimes(1);
    clearReceiverRestrictions();
    expect(getViewLockPolicy().readOnlyInspector).toBeUndefined();
    expect(componentMutationRefusal()).toBeNull();
    expect(documentEditLockRefusal()).toBeNull(); off();
  });

  it('overlays a base policy without taking its owner slot', () => {
    const release = setViewLockPolicy({ disableForce: true });
    setReceiverRestrictions({ edit: true, export: false });
    expect(getViewLockPolicy()).toMatchObject({ disableForce: true, readOnlyInspector: true });
    clearReceiverRestrictions();
    expect(getViewLockPolicy()).toEqual({ disableForce: true });
    setReceiverRestrictions({ edit: true, export: false });
    release();
    expect(getViewLockPolicy()).toEqual({ readOnlyInspector: true });
  });

  it('keeps the restricted-view reason of a read-only base owner', () => {
    const release = setViewLockPolicy({ readOnlyInspector: true });
    setReceiverRestrictions({ edit: true, export: false });
    expect(componentMutationRefusal()).toBe('restricted-view');
    clearReceiverRestrictions();
    expect(getViewLockPolicy().readOnlyInspector).toBe(true);
    release();
  });

  it('refuses scoped and macro write commands for ui and mcp alike, runs read-only and runtime commands', async () => {
    const registry = new CommandRegistry();
    const run = vi.fn(() => 'ran');
    const impl: CommandImpl<Record<string, unknown>, string> = { enabled: () => true, run, resolveArgs: (_c, a) => a };
    const base = { available: true, unavailableReason: '', argsSchema: {}, eagerImpl: impl, impl: async () => impl } as const;
    registry.register({ ...base, id: 'probe.write', label: 'Write', readOnly: false, scope: 'authoring' });
    registry.register({ ...base, id: 'probe.macro', label: 'Macro', readOnly: false, scope: 'none', macro: true });
    registry.register({ ...base, id: 'probe.read', label: 'Read', readOnly: true, scope: 'none' });
    registry.register({ ...base, id: 'probe.runtime', label: 'Runtime', readOnly: false, scope: 'none' });
    const viewer = { modes: { activeMode: 'commissioning' } } as unknown as RVViewer;
    setReceiverRestrictions({ edit: true, export: false });
    for (const origin of ['ui', 'mcp'] as const) {
      for (const id of ['probe.write', 'probe.macro']) {
        expect(await registry.execute(id, {}, { origin, viewer })).toMatchObject({ ok: false, reason: RECEIVER_EDIT_REFUSAL });
        expect(registry.enabled(id, {}, viewer)).toMatchObject({ reason: RECEIVER_EDIT_REFUSAL });
      }
    }
    expect(run).not.toHaveBeenCalled();
    expect(await registry.execute('probe.read', {}, { origin: 'mcp', viewer })).toMatchObject({ ok: true });
    expect(await registry.execute('probe.runtime', {}, { origin: 'mcp', viewer })).toMatchObject({ ok: true });
    clearReceiverRestrictions();
    expect(await registry.execute('probe.write', {}, { origin: 'ui', viewer })).toMatchObject({ ok: true });
  });
});

describe('E3 RvDocument backstop', () => {
  const rename = { id: 'rename', ts: 1, schemaV: 1, kind: 'renameNode', nodePath: 'N', name: 'new', prevName: 'old' } as const;

  it('refuses model ops through applyOp and applyPlanned, keeps view ops and replay', async () => {
    const { RvDocument } = await import('../src/core/ops/rv-document');
    const applyForward = vi.fn(async () => {});
    const doc = new RvDocument({ id: 'd', name: '', mode: 'scene', executor: { applyForward, applyInverse: async () => {} } });
    setReceiverRestrictions({ edit: true, export: false });
    await expect(doc.applyOp(rename)).rejects.toThrow(RECEIVER_EDIT_REFUSAL);
    await expect(doc.applyPlanned(() => ({ op: rename, result: 1 }))).rejects.toThrow(RECEIVER_EDIT_REFUSAL);
    expect(applyForward).not.toHaveBeenCalled();
    expect(doc.canUndo()).toBe(false);
    await doc.applyOp({ id: 'camera', ts: 1, schemaV: 1, kind: 'setCamera', preset: null, prev: null });
    expect(applyForward).toHaveBeenCalledTimes(1);
    // DES run configuration (clock window, seed) is operation, not model.
    await doc.applyOp({ id: 'end', ts: 1, schemaV: 1, kind: 'setField', nodePath: 'DES', componentType: 'DESManager',
      fieldName: 'EndTime', value: 60, prev: 0 } as never);
    expect(applyForward).toHaveBeenCalledTimes(2);
    await expect(doc.applyOp({ id: 'speed', ts: 1, schemaV: 1, kind: 'setField', nodePath: 'D', componentType: 'Drive',
      fieldName: 'TargetSpeed', value: 60, prev: 0 } as never)).rejects.toThrow(RECEIVER_EDIT_REFUSAL);
    await doc.replayOps([{ ...rename, id: 'replayed' }]);
    expect(applyForward).toHaveBeenCalledTimes(3);
    clearReceiverRestrictions();
    await doc.applyOp({ ...rename, id: 'after' });
    expect(applyForward).toHaveBeenCalledTimes(4);
  });
});

describe('variant authoring (finding 2)', () => {
  it('refuses create, rename, describe, edit and delete but leaves the store unchanged', async () => {
    const store = new VariantStore({ apply: async () => ({ ok: true, captured: [] }) as never, readBase: () => null });
    const made = store.create('A');
    expect(made.ok).toBe(true);
    const id = (made as { id: string }).id;
    setReceiverRestrictions({ edit: true, export: false });
    expect(store.create('B')).toEqual({ ok: false, error: RECEIVER_EDIT_REFUSAL });
    expect(store.rename(id, 'C')).toEqual({ ok: false, error: RECEIVER_EDIT_REFUSAL });
    expect(store.describe(id, 'x')).toEqual({ ok: false, error: RECEIVER_EDIT_REFUSAL });
    expect(await store.set(id, { address: 'a#1', component: 'Drive', field: 'TargetSpeed' }, 1))
      .toEqual({ ok: false, error: RECEIVER_EDIT_REFUSAL });
    expect(await store.remove(id)).toEqual({ ok: false, error: RECEIVER_EDIT_REFUSAL });
    clearReceiverRestrictions();
    expect(store.rename(id, 'C')).toMatchObject({ ok: true });
  });
});

describe('E6 / X1', () => {
  it('lets plc.deploy redeploy only the authored program while the model is locked', () => {
    const authored = 'PROGRAM Main VAR n : INT; END_VAR n := 1; END_PROGRAM';
    const node = { userData: { realvirtual: { PLCProgram: { Code: authored } } } };
    const ctx = { viewer: { registry: { getNode: (p: string) => (p === 'Cell/PLC' ? node : null) } } } as unknown as CommandContext;
    setReceiverRestrictions({ edit: true, export: false });
    expect(plcDeployLockRefusal(ctx.viewer, authored.replace('n := 1', 'n := 2'), 'Cell/PLC')).toBe(RECEIVER_EDIT_REFUSAL);
    expect(plcDeployLockRefusal(ctx.viewer, authored, 'Cell/PLC')).toBeNull();
    expect(plcDeploy.enabled(ctx, { code: authored.replace('n := 1', 'n := 2'), program: 'Cell/PLC' }))
      .toMatchObject({ reason: RECEIVER_EDIT_REFUSAL, kind: 'refused' });
    expect(plcDeploy.enabled(ctx, { code: authored, program: 'Cell/PLC' })).not.toMatchObject({ reason: RECEIVER_EDIT_REFUSAL });
    clearReceiverRestrictions();
    expect(plcDeployLockRefusal(ctx.viewer, 'anything', 'Cell/PLC')).toBeNull();
  });

  it('reports an export lock for the receiver export half only', () => {
    expect(isSharedModelExportLocked()).toBe(false);
    setReceiverRestrictions({ edit: true, export: false });
    expect(isSharedModelExportLocked()).toBe(false);
    setReceiverRestrictions({ edit: false, export: true });
    expect(isSharedModelExportLocked()).toBe(true);
  });
});
