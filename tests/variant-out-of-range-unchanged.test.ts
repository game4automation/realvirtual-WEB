// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { loadSchemaFromSpec, paramApplyOf, registerComponentSchema, registerParamApply } from '../src/core/engine/rv-component-registry';
import { registerParamRebuild } from '../src/core/params/rv-param-apply';
import { createVariantsRuntime, type VariantsRuntime, type VariantsViewer } from '../src/plugins/variants/variants-runtime';

const type = 'PackPattern';
const key = { address: '#part', component: type, field: 'Columns' };
const runtimes: VariantsRuntime[] = [];
let restoreFixture: (() => void) | undefined;

afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.dispose();
  restoreFixture?.();
  restoreFixture = undefined;
});

function fixture() {
  const node = new Object3D();
  node.userData.realvirtual = { [type]: { Columns: 2 } };
  const viewer = {
    isSimulationPaused: false,
    setSimulationPaused() {},
    resetSimulation() {},
    structuralEdit: async <T>(fn: () => T | Promise<T>) => fn(),
    simulationKernel: null,
    registry: {
      getNodeByAddress: (id: string) => id === 'part' ? node : null,
      getNode: () => node,
      getAddressForNode: () => '#part',
    },
    getPlugin: () => undefined,
  };
  const runtime = createVariantsRuntime({ viewer: () => viewer as unknown as VariantsViewer, documentLoadId: () => 'fixture' });
  runtimes.push(runtime);
  return { node, runtime };
}

describe('variant values outside field limits (plan-2407 9.2a)', () => {
  it('applies zero through activation, undo/redo and reloading the saved active variant', async () => {
    const schema = loadSchemaFromSpec(type);
    expect(schema.Columns.min).toBe(1);
    registerComponentSchema(type, schema);
    // Supply only the renderer-free rebuild host; admission, store and field writes are real.
    const previousMode = paramApplyOf(type);
    registerParamApply(type, 'rebuild');
    const unregister = registerParamRebuild(type, async () => {});
    restoreFixture = () => { unregister(); registerParamApply(type, previousMode); };

    const first = fixture();
    expect((await first.runtime.bindDocument({ userData: {} }, { applyActive: false })).ok).toBe(true);
    const created = first.runtime.create('Stored zero');
    expect(created.ok).toBe(true);
    const id = (created as { id: string }).id;
    expect((await first.runtime.store.set(id, key, 0)).ok).toBe(true);
    expect((await first.runtime.activate(id)).ok).toBe(true);
    expect(first.node.userData.realvirtual[type].Columns).toBe(0);
    // Activation clears both history stacks; it is not an undoable value edit.
    expect(await first.runtime.store.undo()).toEqual({ ok: false, error: 'nothing-to-undo' });
    expect(await first.runtime.store.redo()).toEqual({ ok: false, error: 'nothing-to-undo' });
    expect(first.node.userData.realvirtual[type].Columns).toBe(0);

    expect((await first.runtime.store.set(id, key, 3)).ok).toBe(true);
    expect(first.node.userData.realvirtual[type].Columns).toBe(3);
    expect(await first.runtime.store.undo()).toMatchObject({ ok: true });
    expect(first.node.userData.realvirtual[type].Columns).toBe(0);
    expect(await first.runtime.store.redo()).toMatchObject({ ok: true });
    expect(first.node.userData.realvirtual[type].Columns).toBe(3);
    // A fresh edit also exercises redoing the below-minimum value through the real apply service.
    expect((await first.runtime.store.set(id, key, 0)).ok).toBe(true);
    expect(first.node.userData.realvirtual[type].Columns).toBe(0);
    expect(await first.runtime.store.undo()).toMatchObject({ ok: true });
    expect(first.node.userData.realvirtual[type].Columns).toBe(3);
    expect(await first.runtime.store.redo()).toMatchObject({ ok: true });
    expect(first.node.userData.realvirtual[type].Columns).toBe(0);

    const saved = JSON.parse(JSON.stringify(first.runtime.store.snapshot()));
    expect(saved.active).toBe(id);
    first.runtime.dispose();
    runtimes.splice(runtimes.indexOf(first.runtime), 1);
    const reloaded = fixture();
    expect((await reloaded.runtime.bindDocument({ userData: { realvirtual: { Variants: saved } } }, { applyActive: true })).ok).toBe(true);
    expect(reloaded.runtime.store.sceneVariant).toBe(id);
    expect(reloaded.node.userData.realvirtual[type].Columns).toBe(0);
    expect((await reloaded.runtime.activate(null)).ok).toBe(true);
    expect(reloaded.node.userData.realvirtual[type].Columns).toBe(2);
  });
});
