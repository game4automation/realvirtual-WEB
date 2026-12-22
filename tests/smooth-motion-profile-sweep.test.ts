// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { MotionBindingSession, RVMotionAxis, RVMotionGroup, registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { MOTION_ERROR } from '@rv-private/plc/rv-motion-kernel';
import { RVPlcProgram, registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import { WasmSmoothMotionProvider } from '@rv-private/smooth-motion/rv-smooth-motion-provider';
import { SMOOTH_MOTION_WASM_URL } from '@rv-private/smooth-motion/rv-smooth-motion-wasm-url';
import { applySchema, resolveComponentRefs, type ComponentContext, type RVComponent } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import {
  createMotionSnapshot, OUTCOME_ALREADY_AT_TARGET, SMOOTH_OK,
  resetSmoothMotionDegradation, smoothMotionRegistry, type MotionSnapshot, type SmoothMotionProvider,
} from '../src/core/engine/rv-smooth-motion-port';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { FakeSmoothMotionProvider } from './_smooth-motion-fakes';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
  resetProblemsForTests(); resetSlotAuthority(); smoothMotionRegistry.reset(); resetSmoothMotionDegradation();
});

/** Closed-form rest-to-rest duration, used only as a test oracle (LOP #346). */
function restToRestDuration(length: number, vmax: number, amax: number, jerk: number): number {
  const rampTime = (v: number): number => v * jerk >= amax * amax
    ? v / amax + amax / jerk : 2 * Math.sqrt(v / jerk);
  const rampDistance = vmax * rampTime(vmax) / 2;
  if (length >= 2 * rampDistance) {
    // vmax reached: two ramps plus cruise.
    return 2 * rampTime(vmax) + (length - 2 * rampDistance) / vmax;
  }
  // Without cruise, L = vp * (vp/a + a/j) if amax is reached:
  // vp = (-r + sqrt(r*r + 4*L/a)) * a/2, r = a/j.
  // Otherwise L = 2*vp*sqrt(vp/j), hence vp = (L*sqrt(j)/2)^(2/3).
  const r = amax / jerk;
  let vp = (-r + Math.sqrt(r * r + 4 * length / amax)) * amax / 2;
  if (vp * jerk < amax * amax) vp = (length * Math.sqrt(jerk) / 2) ** (2 / 3);
  return 2 * rampTime(vp);
}

describe('LOP #346: real WASM rest-to-rest profile sweep', () => {
  let provider: WasmSmoothMotionProvider;
  let loaded = false;
  beforeAll(async () => {
    provider = new WasmSmoothMotionProvider();
    loaded = await provider.load();
  });

  for (const length of [1e-12, 1e-10, 1e-9, 1e-8, 1e-7, 1e-6, 1e-5]) {
    it(`accepts a tiny target L=${length}`, ctx => {
      if (!loaded) {
        ctx.skip(
          `rv_smooth_motion.wasm unavailable (url=${SMOOTH_MOTION_WASM_URL ?? 'none'}, `
          + `${provider.failure}: ${provider.failureDetail})`,
        );
        return;
      }
      const handle = provider.create();
      expect(handle).not.toBe(0);
      try {
        expect(provider.configure(handle, 1000, 5000, 100000)).toBe(SMOOTH_OK);
        expect(provider.setState(handle, { position: 0, velocity: 0, acceleration: 0 })).toBe(SMOOTH_OK);
        const snapshot = createMotionSnapshot();
        const status = provider.setTarget(handle, length, 0, snapshot);
        const empty = snapshot.duration === 0;
        const note = `L=${length}, v=1000, a=5000, j=100000, duration=${snapshot.duration}, empty=${empty}`;
        expect(status, note).toBe(SMOOTH_OK);
        if (length >= 1e-6) expect(empty, note).toBe(false);
      } finally {
        provider.destroy(handle);
      }
    });
  }

  for (const [v, a, j] of [
    [1000, 5000, 100000],
    [2000, 10000, 200000],
    [500, 2000, 20000],
  ]) it(`matches the closed-form duration for v=${v}, a=${a}, j=${j}`, ctx => {
    if (!loaded) {
      ctx.skip(
        `rv_smooth_motion.wasm unavailable (url=${SMOOTH_MOTION_WASM_URL ?? 'none'}, `
        + `${provider.failure}: ${provider.failureDetail})`,
      );
      return;
    }
    const lengths = [149.99999999999997, 149.99999999999994, 74.99999999999999];
    for (let length = 1; length <= 600; length++) {
      lengths.push(length, length - 1e-6, length - 1e-9,
        length * (1 - 2 ** -52), length * (1 + 2 ** -52));
    }
    const handle = provider.create();
    expect(handle).not.toBe(0);
    try {
      expect(provider.configure(handle, v, a, j)).toBe(SMOOTH_OK);
      const snapshot = createMotionSnapshot();
      for (const length of lengths) {
        const note = `L=${length}, v=${v}, a=${a}, j=${j}`;
        expect(provider.setState(handle, { position: 0, velocity: 0, acceleration: 0 }), note).toBe(SMOOTH_OK);
        expect(provider.setTarget(handle, length, 0, snapshot), note).toBe(SMOOTH_OK);
        expect(Math.abs(snapshot.duration - restToRestDuration(length, v, a, j)), note).toBeLessThanOrEqual(1e-6);
        if (length > 1e-6) expect(snapshot.outcome, note).not.toBe(OUTCOME_ALREADY_AT_TARGET);
      }
    } finally {
      provider.destroy(handle);
    }
  });
});

const limits = { velocity: 1000, acceleration: 5000, deceleration: 5000, jerk: 100000 };

/** Same component/binding/runtime access pattern as rv-motion-group.test.ts. */
async function motionFixture(provider: SmoothMotionProvider) {
  smoothMotionRegistry.register(provider);
  registerMotionComponents(); registerPlcProgramComponent();
  const scene = new Scene(); scene.name = 'Cell';
  const registry = new NodeRegistry(), store = new SignalStore();
  const components: RVComponent[] = [];
  const reapply = new SignalReapplyRegistry();
  const context = { registry, signalStore: store, scene, root: scene, expectSceneReady: true, reapply } as unknown as ComponentContext;
  const session = new MotionBindingSession();
  cleanup.push(() => { session.dispose(); for (const component of components) component.dispose?.(); });
  function node(parent: Object3D, name: string, id: string) {
    const n = new Object3D(); n.name = name; parent.add(n); setNodeId(n, id);
    registry.registerNode(NodeRegistry.computeNodePath(n), n); registry.registerNodeId(n, '');
    return n;
  }
  function attach<T extends RVComponent>(n: Object3D, type: string, component: T) {
    registry.register(type, NodeRegistry.computeNodePath(n), component); components.push(component); return component;
  }
  const source = 'PROGRAM Main VAR motion : AXES_GROUP_REF; END_VAR END_PROGRAM';
  const programNode = node(scene, 'Program', 'program');
  programNode.userData.realvirtual.PLCProgram = { Code: source, Active: true };
  const program = attach(programNode, 'PLCProgram', new RVPlcProgram(programNode));
  const groupNode = node(scene, 'Motion', 'group');
  groupNode.userData.realvirtual.MotionGroup = {
    Program: { type: 'ComponentReference', address: '#program', componentType: 'PLCProgram' }, Variable: 'motion',
  };
  const group = attach(groupNode, 'MotionGroup', new RVMotionGroup(groupNode));
  applySchema(group as unknown as Record<string, unknown>, RVMotionGroup.schema, groupNode.userData.realvirtual.MotionGroup);
  Object.assign(group, { Velocity: limits.velocity, Acceleration: limits.acceleration, Deceleration: limits.deceleration, Jerk: limits.jerk });
  const axisNode = node(groupNode, 'Axis', 'axis');
  axisNode.userData.realvirtual.MotionAxis = { Name: 'X' };
  const axis = attach(axisNode, 'MotionAxis', new RVMotionAxis(axisNode)); axis.Name = 'X';
  const signalNode = node(scene, 'Setpoint', 'setpoint'), signal = 'root.X';
  signalNode.userData.realvirtual.PLCOutputFloat = { Name: signal };
  store.register(signal, NodeRegistry.computeNodePath(signalNode), 0, 'PLCOutputFloat');
  axisNode.userData.realvirtual.MotionAxis.Setpoint = { type: 'ComponentReference', address: '#setpoint', componentType: 'PLCOutputFloat' };
  applySchema(axis as unknown as Record<string, unknown>, RVMotionAxis.schema, axisNode.userData.realvirtual.MotionAxis);
  resolveComponentRefs(axis as unknown as Record<string, unknown>, registry);
  resolveComponentRefs(group as unknown as Record<string, unknown>, registry);
  program.init(context); axis.init(context); group.init(context);
  axis.onSceneReady(context); group.onSceneReady(context);
  const runtime = new RVPlcRuntime(store); cleanup.push(() => runtime.dispose());
  runtime.setMotionScene(scene, registry);
  const path = NodeRegistry.computeNodePath(programNode), runner = runtime.ensure(path, 'Main');
  expect(await runner.deploy(source)).toEqual([]);
  const kernel = runtime.motionKernel(path, 'motion')!; expect(kernel).not.toBeNull(); kernel.enable();
  return { store, signal, runtime, kernel };
}

class EmptyProfileProvider extends FakeSmoothMotionProvider {
  override setTarget(handle: number, position: number, velocity: number, out: MotionSnapshot): number {
    // Plan at the unchanged initial state to model the erroneous empty profile.
    return super.setTarget(handle, position > 0 ? 0 : position, velocity, out);
  }
}

describe('LOP #346: kernel empty-profile guard', () => {
  let provider: WasmSmoothMotionProvider;
  let loaded = false;
  beforeAll(async () => {
    provider = new WasmSmoothMotionProvider();
    loaded = await provider.load();
  });

  for (const distance of [1e-8, 1e-7, 1e-6]) {
    it(`completes a Cartesian move by ${distance} without faulting`, async ctx => {
      if (!loaded) {
        ctx.skip(
          `rv_smooth_motion.wasm unavailable (url=${SMOOTH_MOTION_WASM_URL ?? 'none'}, `
          + `${provider.failure}: ${provider.failureDetail})`,
        );
        return;
      }
      const f = await motionFixture(provider);
      const start = f.kernel.readPosition().x;
      const id = f.kernel.moveAbsolute(start + distance, { ...limits, bufferMode: 0 });
      for (let n = 0; n < 60; n++) f.runtime.stepMotion(1 / 60);
      expect(f.kernel.command(id)).toMatchObject({ status: 'done', errorId: 0 });
      expect(f.kernel.errorId).toBe(0);
      expect(f.kernel.state).toBe('GroupStandby');
    });
  }

  it('faults a real move planned as empty and keeps the axis at its start', async () => {
    const provider = new EmptyProfileProvider(), f = await motionFixture(provider);
    const start = f.kernel.readPosition().x;
    const id = f.kernel.moveAbsolute(74.99999999999999, { ...limits, bufferMode: 0 });
    const successor = f.kernel.moveAbsolute(150, { ...limits, bufferMode: 1 });
    // Check acceptance and later ticks: an empty profile must never become Done.
    expect(f.kernel.command(id)).toMatchObject({ status: 'error', errorId: MOTION_ERROR.PROVIDER });
    // The first move faults on acceptance, so the buffered successor is rejected by the state guard.
    expect(f.kernel.command(successor)).toMatchObject({ status: 'error', errorId: MOTION_ERROR.STATE });
    for (let n = 0; n < 60; n++) f.runtime.stepMotion(1 / 60);
    expect(f.kernel.command(id)).toMatchObject({ status: 'error', errorId: MOTION_ERROR.PROVIDER });
    expect(f.kernel.command(successor)).toMatchObject({ status: 'error', errorId: MOTION_ERROR.STATE });
    expect(provider.opsOf('setTarget')).toHaveLength(1);
    expect(f.kernel.errorId).toBe(MOTION_ERROR.PROVIDER);
    expect(f.kernel.state).toBe('GroupErrorStop');
    expect(f.kernel.readPosition().x).toBe(start);
    expect(f.store.getFloat(f.signal)).toBe(start);
  });
});
