// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial } from 'three';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { SimControllerPlugin } from '../src/plugins/sim-controller';
import gates from '../release-gates.json';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { setNodeId } from '../src/core/engine/rv-node-id';
import type { RVResetZone } from '../src/core/engine/rv-reset-zone';
import type { RVKeyBinding } from '../src/core/engine/rv-key-binding';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';

let handle: TestViewerHandle | undefined;
afterEach(() => { handle?.dispose(); handle = undefined; vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function audience(kind: 'dev' | 'customer' | 'withheld'): void {
  vi.stubGlobal('__RV_RELEASED_GATES__', kind === 'withheld' ? [] : Object.entries(gates.gates)
    .filter(([, gate]) => kind === 'dev' || gate.stage !== 'development').map(([id]) => id));
}
const ref = (id: string, componentType = '') => ({ type: 'ComponentReference', address: `#${id}`, componentType });
async function model(types: readonly string[]): Promise<ArrayBuffer> {
  const root = new Group(); root.name = 'PinballFixture'; setNodeId(root, 'pinball-fixture');
  const node = (name: string) => {
    const group = new Group(); group.name = name; setNodeId(group, name.toLowerCase()); root.add(group); return group;
  };
  for (const [name, signalType] of [['Hit', 'PLCInputBool'], ['Drain', 'PLCInputBool'], ['Key', 'PLCInputBool']] as const) {
    node(name).userData.realvirtual[signalType] = { Name: `Pinball${name}`, Status: { Value: false } };
  }
  node('Launch').position.set(0, 0.1, 0);
  for (const key of types) {
    const type = key.replace(/_\d+$/, '');
    const owner = node(`${type}Owner`);
    const data = type === 'Kicker' ? { HitSignal: ref('hit', 'PLCInputBool') }
      : type === 'ResetZone' ? { ResetTarget: ref('launch'), DrainedSignal: ref('drain', 'PLCInputBool') }
        : { Keys: ['KeyZ', 'ArrowLeft', 'Space'], Signal: ref('key', 'PLCInputBool') };
    owner.userData.realvirtual[key] = data;
    const geometry = new BoxGeometry(0.02, 0.02, 0.02), material = new MeshStandardMaterial();
    owner.add(new Mesh(geometry, material));
  }
  try { return await objectToGlb(root); }
  finally { root.traverse(node => { if (node instanceof Mesh) { node.geometry.dispose(); (node.material as MeshStandardMaterial).dispose(); } }); }
}
async function viewer(kind: 'dev' | 'customer' | 'withheld') {
  audience(kind); handle = await createTestViewer('webgl', { desRunner: false }); return handle.viewer;
}

describe('physics interaction features through the real model-load path (plan-2738 P2a)', () => {
  it.each([
    ['Kicker', 'physics-interaction'], ['ResetZone', 'physics-interaction'], ['KeyBinding', 'key-binding'],
  ] as const)('%s activates %s only when discovered, including suffixed extras', async (type, feature) => {
    const v = await viewer('dev');
    expect(v.features.isDeclared(feature)).toBe(true);
    expect(v.features.isActive(feature)).toBe(false); expect(v.getPlugin(feature)).toBeUndefined();
    await v.loadModel('empty.glb', { data: await model([]) });
    expect(v.features.isActive(feature)).toBe(false);
    await v.loadModel('pinball.glb', { data: await model([`${type}_1`]) });
    expect(v.features.isActive(feature)).toBe(true);
    expect(v.getPlugin(feature)?.id).toBe(feature);
    // Activation uses the base type. The registry preserves the authored instance key.
    expect(v.registry!.getAll(`${type}_1`)).toHaveLength(1);
    const plugin = v.getPlugin(feature);
    await v.features.ensureForComponentTypes([type]); expect(v.getPlugin(feature)).toBe(plugin);
  }, 60_000);

  it('resolves slots and the bare reset pose before use; model replacement releases input', async () => {
    const v = await viewer('dev');
    await v.loadModel('all.glb', { data: await model(['Kicker', 'ResetZone', 'KeyBinding']) });
    const reset = v.registry!.getAll<RVResetZone>('ResetZone')[0].instance;
    const binding = v.registry!.getAll<RVKeyBinding>('KeyBinding')[0].instance;
    expect(reset.ResetTarget?.name).toBe('Launch');
    expect(v.registry!.getPathForNode(reset.ResetTarget!)).toBeTruthy();
    expect(typeof reset.DrainedSignal).toBe('string'); expect(typeof binding.Signal).toBe('string');
    handle!.container.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyZ', bubbles: true }));
    const store = v.signalStore!; expect(store.getBoolByPath(binding.Signal!)).toBe(true);
    await v.loadModel('empty.glb', { data: await model([]) });
    expect(v.registry!.getAll('KeyBinding')).toHaveLength(0);
    const writes = store.getWriterInventory().filter(row => row.writerId.startsWith('hmi:keybinding:')).reduce((n, row) => n + row.writeCount, 0);
    handle!.container.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyZ', bubbles: true }));
    expect(store.getWriterInventory().filter(row => row.writerId.startsWith('hmi:keybinding:')).reduce((n, row) => n + row.writeCount, 0)).toBe(writes);
  }, 60_000);

  it('gives Space to the active scene and restores Play/Pause on unload', async () => {
    const v = await viewer('dev');
    v.use(new SimControllerPlugin(), 'core');
    const execute = vi.spyOn(commandRegistry, 'execute');
    const space = (type: 'keydown' | 'keyup', repeat = false) => {
      const event = new KeyboardEvent(type, { code: 'Space', key: ' ', bubbles: true, cancelable: true, repeat });
      handle!.container.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const paused = () => v.simulationPauseReasons.includes('user');
    await v.loadModel('empty.glb', { data: await model([]) });
    await v.whenSceneReady();
    expect(space('keydown')).toBe(true);
    space('keyup');
    await expect.poll(paused).toBe(true);
    space('keydown');
    space('keyup');
    await expect.poll(paused).toBe(false);

    await v.loadModel('bound.glb', { data: await model(['KeyBinding']) });
    const binding = v.registry!.getAll<RVKeyBinding>('KeyBinding')[0].instance;
    await v.whenSceneReady();
    execute.mockClear();
    const pressed = () => v.signalStore!.getBoolByPath(binding.Signal!);
    expect(space('keydown')).toBe(true);
    expect(pressed()).toBe(true);
    expect(space('keydown', true)).toBe(true);
    space('keyup');
    expect(pressed()).toBe(false);
    expect(execute.mock.calls.some(([id]) => id === 'sim.playPause')).toBe(false);
    expect(paused()).toBe(false);

    await v.loadModel('unbound.glb', { data: await model([]) });
    await v.whenSceneReady();
    expect(v.registry!.getAll('KeyBinding')).toHaveLength(0);
    expect(paused()).toBe(false);
    execute.mockClear();
    expect(space('keydown')).toBe(true);
    space('keyup');
    expect(execute.mock.calls.filter(([id]) => id === 'sim.playPause')).toHaveLength(1);
    await expect.poll(paused).toBe(true);
  }, 60_000);

  // Since plan-2738 P4 (Thomas 2026-12-16) both gates are released, so the customer audience declares them.
  it('customer audience declares both released features and activates them on discovery', async () => {
    const v = await viewer('customer');
    for (const id of ['physics-interaction', 'key-binding']) expect(v.features.isDeclared(id)).toBe(true);
    await v.loadModel('released.glb', { data: await model(['Kicker', 'ResetZone', 'KeyBinding']) });
    for (const id of ['physics-interaction', 'key-binding']) expect(v.features.isActive(id)).toBe(true);
  }, 60_000);

  it('a withheld gate keeps both features out even when all component triggers occur', async () => {
    const v = await viewer('withheld');
    for (const id of ['physics-interaction', 'key-binding']) expect(v.features.isDeclared(id)).toBe(false);
    await v.loadModel('withheld.glb', { data: await model(['Kicker', 'ResetZone', 'KeyBinding']) });
    for (const id of ['physics-interaction', 'key-binding']) {
      expect(v.features.isActive(id)).toBe(false); expect(v.getPlugin(id)).toBeUndefined();
    }
  }, 60_000);
});
