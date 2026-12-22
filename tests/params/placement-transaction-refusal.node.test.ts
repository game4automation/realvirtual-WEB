// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { isParamApplyBusy, runTransaction, type ParamApplyViewer } from '../../src/core/params/rv-param-apply';
import { PlacementExternalReferencesError } from '../../src/core/params/rv-param-placement-check';
import { assertPlacementReferences, registerPlacementReferenceVeto } from '../../src/core/params/rv-param-placement-check';
import { Object3D } from 'three';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';

afterEach(() => vi.useRealTimers());
function host() {
  const viewer = { isSimulationPaused: false, resetSimulation: vi.fn(), setSimulationPaused: vi.fn(),
    structuralEdit: vi.fn(async (body: () => Promise<void>) => body()),
    simulationKernel: { mode: 'des', hasDesLifecycle: () => true, onDesLifecycle: vi.fn(() => () => {}) } };
  return { viewer, transaction: { viewer: viewer as ParamApplyViewer, documentLoadId: () => 'doc',
    signal: () => new AbortController().signal, boundTimeoutMs: 20 } };
}

it('refuses external references inside the lock without opening a structural edit, pausing, or resetting', async () => {
  const { viewer, transaction } = host(), body = vi.fn();
  const result = await runTransaction({ ...transaction, preflight() {
    expect(isParamApplyBusy()).toBe(true);
    throw new PlacementExternalReferencesError('Station', ['#holder LogicStep_DriveTo.drive']);
  } }, body);
  expect(result).toMatchObject({ ok: false, error: 'placement-has-external-references' });
  expect(body).not.toHaveBeenCalled(); expect(viewer.structuralEdit).not.toHaveBeenCalled();
  expect(viewer.resetSimulation).not.toHaveBeenCalled(); expect(viewer.setSimulationPaused).not.toHaveBeenCalled();
  expect(viewer.simulationKernel.onDesLifecycle).not.toHaveBeenCalled(); expect(isParamApplyBusy()).toBe(false);
});

it.each(['placement-rebuild-failed', 'placement-rollback-failed'])('a missing bound event cannot turn %s into a successful edit', async error => {
  vi.useFakeTimers();
  const { viewer, transaction } = host();
  const pending = runTransaction(transaction, async () => ({ ok: false, error, detail: 'Original structural failure' }));
  await vi.runAllTimersAsync();
  expect(await pending).toEqual({ ok: false, error, detail: 'Original structural failure' });
  expect(viewer.resetSimulation).toHaveBeenCalledOnce(); expect(isParamApplyBusy()).toBe(false);
});

it('caps refusal diagnostics at five holders', () => {
  const error = new PlacementExternalReferencesError('Station', Array.from({ length: 7 }, (_, i) => `#holder${i} Component.Field`));
  expect(error.message).toContain('#holder4'); expect(error.message).not.toContain('#holder5');
    expect(error.message).toBe("Cannot switch 'Station' on or off: 7 component(s) outside it still refer to it (#holder0 Component.Field; #holder1 Component.Field; #holder2 Component.Field; #holder3 Component.Field; #holder4 Component.Field). Switching a placement that other parts of the model refer to is not supported yet.");
});

it('asks runtime vetoes inside admission and releases them when their owner disposes', () => {
  const root = new Object3D(), placement = new Object3D(), holder = new Object3D();
  root.name = 'Document'; placement.name = 'Robot cell'; holder.name = 'Program';
  setNodeId(root, 'document'); setNodeId(placement, 'placement'); setNodeId(holder, 'program');
  root.add(placement, holder);
  const registry = new NodeRegistry(); registry.registerDocument(root);
  const veto = vi.fn((current: NodeRegistry, roots: readonly Object3D[]) => {
    expect(current).toBe(registry); expect(roots).toEqual([placement]);
    return [{ holder, component: 'PLCProgram', field: 'Kinematics' }];
  });
  const release = registerPlacementReferenceVeto(veto);
  try {
    expect(() => assertPlacementReferences(registry, ['#placement'])).toThrow(
      "Cannot switch 'Robot cell' on or off: 1 component(s) outside it still refer to it (#program PLCProgram.Kinematics).");
  } finally { release(); }
  expect(() => assertPlacementReferences(registry, ['#placement'])).not.toThrow();
  expect(veto).toHaveBeenCalledOnce();
});
