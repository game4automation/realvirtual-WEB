// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => {
  Object.defineProperty(globalThis, '__RV_RELEASED_GATES__', { value: ['robot.pointBinding'], configurable: true, writable: true });
});
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { robotPathCommandDescriptors } from '../src/core/hmi/robot-path-command-descriptors';
import { registerIKTargetBindStImpl } from '../src/core/hmi/ik-target-bind-st-command';
import { bindIKTargetToSt } from '../../realvirtual-WebViewer-Private~/src/plc/ik-target-bind-st';
import { registerMotionTargetComponent } from '../../realvirtual-WebViewer-Private~/src/plc/rv-motion-target';
import { registerMotionComponents } from '../../realvirtual-WebViewer-Private~/src/plc/rv-motion-group';
import {
  bindingInFile, componentSaveWorld, GROUP_ID, loadedBinding,
  resetComponentSaveStorage, type ComponentSaveWorld,
} from './helpers/scene-component-save-fixture';

let world: ComponentSaveWorld | undefined;
let unregister: (() => void) | undefined;
let urlBefore: string;
beforeEach(async () => {
  urlBefore = location.href;
  await resetComponentSaveStorage();
  registerMotionComponents(); registerMotionTargetComponent();
});
afterEach(async () => {
  unregister?.(); unregister = undefined;
  vi.restoreAllMocks();
  world?.dispose(); world = undefined;
  await resetComponentSaveStorage();
  history.replaceState(history.state, '', urlBefore);
});

describe('plan-2646 planner setPlcName real save roundtrip', { timeout: 120_000 }, () => {
  it.each([true, false])('9: binding with Group=%s is one undo step and survives Save/Reopen/Save byte-identically', async withGroup => {
    // §9.4 row 9 — RED at saved/reloaded MotionTarget, never at an invented symbol or a mocked bake.
    // Undo/redo and successful command admission are positive controls already supported by P1.
    const w = world = await componentSaveWorld('save-as');
    const commands = new CommandRegistry();
    for (const descriptor of robotPathCommandDescriptors().filter(d => d.id === 'ik.target.setPlcName' || d.id === 'ik.target.openStBinding')) commands.register(descriptor);
    unregister = registerIKTargetBindStImpl(w.viewer, bindIKTargetToSt);
    // Substitute feature activation only; dispatch runs the public command and REAL Private transaction.
    vi.spyOn(w.viewer.features, 'isDeclared').mockReturnValue(true);
    const ensure = vi.spyOn(w.viewer.features, 'ensure').mockResolvedValue(undefined);
    await commands.preload(['ik.target.setPlcName']);
    const registry = w.viewer.registry!;
    const args = { target: registry.getAddressForNode(w.point())!, group: withGroup ? `#${GROUP_ID}` : '', variable: 'P1' };
    expect(registry.componentOn(w.point(), 'IKTarget'), 'synthetic point was constructed by the real loader').toBeTruthy();
    const expectedLive = { Group: withGroup ? { type: 'ComponentReference', componentType: 'MotionGroup', address: `#${GROUP_ID}` } : null, Variable: 'P1' };
    const expectedSaved = withGroup ? expectedLive : { Variable: 'P1' };
    const historyBefore = w.store.document.captureHistory();
    expect(commands.enabled('ik.target.setPlcName', args, w.viewer)).toBe(true);
    expect(await commands.execute('ik.target.setPlcName', args, { viewer: w.viewer, origin: 'ui' })).toMatchObject({ ok: true });
    expect(ensure).toHaveBeenCalledWith('plc', 'command:ik.target.setPlcName');
    expect(w.point().userData.realvirtual.MotionTarget).toEqual(expectedLive);
    expect(w.store.document.opCount).toBe(historyBefore.ops.length + 1);
    await w.store.document.undo();
    expect(w.store.document.ops).toEqual(historyBefore.ops);
    expect(w.point().userData.realvirtual).not.toHaveProperty('MotionTarget');
    await w.store.save();
    expect(bindingInFile(w.bytes())).toBeUndefined();
    await w.store.document.redo();
    expect(w.point().userData.realvirtual.MotionTarget).toEqual(expectedLive);
    expect(w.store.document.opCount).toBe(historyBefore.ops.length + 1);
    expect(await w.store.save()).toBe('saved');
    const first = w.bytes();
    expect(bindingInFile(first)).toEqual(expectedSaved);
    expect(await loadedBinding(first)).toEqual(expectedSaved);
    // Force the bake as well as a repeated explicit Save, so a no-op cannot mask nondeterminism.
    expect(await w.store.exportSceneGlb()).toEqual(first);
    await w.store.save(); expect(w.bytes()).toEqual(first);
    await w.reopen();
    expect(w.point().userData.realvirtual.MotionTarget).toEqual(expectedSaved);
    expect(w.store.document.ops).toEqual([]);
    expect(w.store.document.dirty).toBe(false);
    expect(await w.store.exportSceneGlb()).toEqual(first);
    await w.store.save(); expect(w.bytes()).toEqual(first);
  });
});
