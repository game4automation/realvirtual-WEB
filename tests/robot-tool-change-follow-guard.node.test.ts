// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Matrix4 } from 'three';
import { toolChangeRig, matrixError } from '../../realvirtual-WebViewer-Private~/tests/helpers/robot-tool-change-rig';
import { ContinuousRunner } from '../src/core/material-flow/continuous-runner';
import type { CoreSubsystems } from '../src/core/engine/rv-core-subsystems';
import { SimulationController } from '../src/core/viewer/rv-viewer-simulation';
import type { RVViewer } from '../src/core/rv-viewer';
import { requestToolChange, readToolWorldMatrix } from '../src/core/engine/rv-robot-tool-change-port';

const cleanup: (() => void)[] = [];
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']));
afterEach(() => { cleanup.splice(0).reverse().forEach(off => off()); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each(['Animated', 'Step'])('refreshes the real socket mover before observations/collision on every %s step', mode => {
  const f = toolChangeRig('none'); cleanup.push(f.dispose);
  expect(requestToolChange(f.robot, f.a, 'take')).toEqual({ ok: true });
  const parents = new Map<unknown, unknown>(); f.root.traverse(n => parents.set(n, n.parent));
  let step = 0, observations = 0;
  const observe = () => {
    observations++;
    expect(matrixError(f.a.matrixWorld, readToolWorldMatrix(f.flange, new Matrix4()))).toBeLessThan(1e-10);
    f.root.traverse(n => expect(n.parent).toBe(parents.get(n)));
  };
  const core = { early() {}, drives() { f.move(++step * 7); }, visuals: observe } as unknown as CoreSubsystems;
  if (mode === 'Animated') {
    const runner = new ContinuousRunner({ update: observe, reset() {} }, { tick: observe }, core);
    for (let i = 0; i < 8; i++) runner.tick(.01);
  } else {
    let controller: SimulationController;
    const viewer = {
      logicRunState: 'active', _simTime: 0, _kernel: null, _getKernel: () => null, _coreSubsystems: core,
      emit() {}, _snapshotPrePlugins: () => [], _snapshotPostPlugins: () => [],
      _runTickCallbacks: observe, _pushRenderBackendDriveValue() {}, behaviors: { tick: observe },
      fixedUpdate: (dt: number) => controller.fixedUpdate(dt),
      collisionManager: { flushDue() { observe(); return false; } }, markRenderDirty() {},
    } as unknown as RVViewer;
    // PRE observes the previous step; it is still aligned before the next write.
    controller = new SimulationController(viewer);
    for (let i = 0; i < 8; i++) controller._tickOnce(.01);
  }
  expect(step).toBe(8); expect(observations).toBeGreaterThanOrEqual(8);
});

it('guards bake-picking 8/10/13/15, identity 7/9/12/14 and the open tier seam', () => {
  const runtime = readFileSync(new URL('../../realvirtual-WebViewer-Private~/src/robotics/rv-robot-tool-change.ts', import.meta.url), 'utf8');
  expect(runtime).not.toMatch(/\.(?:attach|add|remove|removeFromParent)\s*\(/);
  expect(runtime).not.toMatch(/(?:\.(?:geometry|index|attributes)\b|ChunkPickData|Partition|dispatchOp|pushHistory|setAssetOverrides)/);
  expect(runtime).not.toMatch(/userData\s*\.[\w.]+\s*=/);
  const port = readFileSync(new URL('../src/core/engine/rv-robot-tool-change-port.ts', import.meta.url), 'utf8');
  expect(port).not.toMatch(/(?:@rv-private|realvirtual-WebViewer-Private)/);
});
