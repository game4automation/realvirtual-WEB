// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * stopper-push-lazy.test.ts — plan-2325: the push step (`rv-stopper-push.ts`)
 * and the replica builder (`rv-runtime-clone-replicas-build.ts`) are lazy
 * modules, and their loads are INIT WORK (`rv-init-work.ts`) the load joins.
 *
 * Contract (main model, through the real load path `loadGLB`):
 *  - guard: a model without `Push` and without a replicating template loads
 *    neither module;
 *  - a model with a pushing stopper does not resolve its load before the push
 *    step arrived: its first ticks equal those of a load with the module
 *    resident (bit-identical trajectory, the dog pushes in its first contact
 *    tick);
 *  - a chain whose element template carries a pushing stopper has its
 *    replicas when the load resolves.
 *
 * Deliberately NO static import of either lazy module here — this file must
 * see them unloaded. (Vitest browser mode isolates test files.) The tests run
 * in file order: the guard first, then the push load, then the replica load.
 * Placement path: `stopper-push-lazy-placement.test.ts`; live switch while
 * the simulation runs: `stopper-push-lazy-live.test.ts`.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Scene } from 'three';
import { stopperPushModule } from '../src/core/engine/rv-transport-stopper';
import { isRuntimeReplicaBuilderLoaded } from '../src/core/engine/rv-runtime-clone-replicas';
import { initWorkPending } from '../src/core/engine/rv-init-work';
import type { RVMovingUnit } from '../src/core/engine/rv-mu';
import type { RVDrive } from '../src/core/engine/rv-drive';
import { clearAllProblems } from '../src/core/hmi/problems-store';
import { driveRef, straightSpline, transformRef } from './chain-fixture';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { node, sceneToGlb } from './helpers/migrate-769-fixtures';

const DT = 1 / 60;
const TICKS = 12;

afterEach(() => clearAllProblems());

function boxMesh(name: string, s: number, extras?: Record<string, unknown>): Mesh {
  const m = new Mesh(new BoxGeometry(s, s, s), new MeshBasicMaterial());
  m.name = name;
  if (extras) m.userData.realvirtual = extras;
  return m;
}

/**
 * A stopper on a jogging axis (+Z, 500 mm/s = 8.3 mm per tick, front face at
 * z 0.01) and a source whose spawned part waits 10 mm ahead of it (rear at
 * z 0.02): the dog reaches the part in the second tick and pushes it on.
 */
async function pushCellGlb(push: boolean): Promise<ArrayBuffer> {
  const scene = new Scene();
  scene.name = 'Cell';
  const axis = node('Axis', {
    Drive: { Direction: 'LinearZ', TargetSpeed: 500, JogForward: true },
    TransportStopper: { Enabled: true, Push: push, Center: { x: 0, y: 0, z: 0 }, Size: { x: 200, y: 100, z: 20 } },
  });
  const part = boxMesh('Part', 0.1, { MU: {} });
  part.position.set(-3, 0, 0);
  const src = node('Src', { Source: { ThisObjectAsMU: 'Part', AutomaticGeneration: false } });
  src.position.set(0, 0, 0.07);
  const floor = boxMesh('Floor', 0.01);
  floor.position.set(0, -1, 0);
  scene.add(axis, part, src, floor);
  return sceneToGlb(scene);
}

/** Load the cell through the real load path and run `TICKS` ticks right away; rear face of the part / front face of the dog per tick. */
async function runPushCell(push: boolean): Promise<{ rear: number[]; front: number[] }> {
  const result = await loadBakedGLB('push-cell.glb', new Scene(), { data: (await pushCellGlb(push)).slice(0), loadKinematicsSidecar: false });
  const tm = result.transportManager;
  const axis = result.drives.find((d) => d.name === 'Axis') as RVDrive;
  const stopper = [...tm.stoppers][0];
  const mu = tm.sources[0].spawnMU() as RVMovingUnit;
  tm.mus.push(mu);
  const rear: number[] = [];
  const front: number[] = [];
  for (let i = 0; i < TICKS; i++) {
    axis.update(DT);
    tm.update(DT);
    rear.push(mu.aabb.min.z);
    front.push(stopper.bounds.max.z);
  }
  return { rear, front };
}

describe('lazy push step: the main-model load waits for it', () => {
  it('guard: a model without Push loads neither the push step nor the replica builder', async () => {
    expect(stopperPushModule()).toBeNull();
    expect(isRuntimeReplicaBuilderLoaded()).toBe(false);
    const { rear } = await runPushCell(false);
    expect(stopperPushModule(), 'no Push = no push step').toBeNull();
    expect(isRuntimeReplicaBuilderLoaded(), 'no replicating template = no builder').toBe(false);
    expect(initWorkPending()).toBe(false);
    // Without push the part stands (a non-pushing stopper only arrests transported parts).
    expect(rear[TICKS - 1]).toBeCloseTo(0.02, 6);
  });

  it('a model with a pushing stopper: the push step is there when the load resolves; the first ticks equal a resident-module load', async () => {
    expect(stopperPushModule()).toBeNull();
    const lazy = await runPushCell(true); // first load: the module was NOT loaded before
    expect(stopperPushModule()).not.toBeNull();
    expect(isRuntimeReplicaBuilderLoaded(), 'a static pushing stopper needs no builder').toBe(false);
    // The first tick in which the dog's front passes the part's rear (0.02) already pushes.
    const contact = lazy.front.findIndex((f) => f > 0.02);
    expect(contact).toBeGreaterThan(0);
    expect(lazy.rear[contact]).toBeGreaterThan(0.02 + 1e-4);
    for (let i = contact; i < TICKS; i++) {
      expect(lazy.rear[i]).toBeGreaterThanOrEqual(lazy.front[i] - 1e-6);
      expect(lazy.rear[i] - lazy.front[i]).toBeLessThan(1e-3);
    }
    const resident = await runPushCell(true); // second load: the module is resident
    expect(lazy.rear).toEqual(resident.rear);
    expect(lazy.front).toEqual(resident.front);
  });
});

describe('lazy replica builder: the main-model load waits for it', () => {
  it('a chain with a pushing stopper on its element template has its replicas when the load resolves', async () => {
    expect(isRuntimeReplicaBuilderLoaded()).toBe(false);
    const scene = new Scene();
    scene.name = 'Cell';
    const stopperFields = { Enabled: true, Push: true, Center: { x: 0, y: 0, z: 0 }, Size: { x: 20, y: 100, z: 100 } };
    const chainDrive = node('ChainDrive', { Drive: { Direction: 'LinearZ', TargetSpeed: 100 } });
    const chainNode = node('Chain', {
      Chain: {
        ConnectedDrive: driveRef('ChainDrive'),
        ChainElement: transformRef('Chain/Carrier'),
        NameChainElement: 'Carrier',
        NumberOfElements: 3,
        CalculatedDeltaPosition: true,
        Spline: straightSpline(),
      },
    });
    chainNode.add(boxMesh('Carrier', 0.05, { ChainElement: { AlignWithChain: true }, TransportStopper: { ...stopperFields } }));
    const floor = boxMesh('Floor', 0.01);
    floor.position.set(0, -1, 0);
    scene.add(chainDrive, chainNode, floor);
    const result = await loadBakedGLB('chain-dogs-lazy.glb', new Scene(), { data: (await sceneToGlb(scene)).slice(0), loadKinematicsSidecar: false });
    expect(isRuntimeReplicaBuilderLoaded()).toBe(true);
    // Three chain dogs (the replicas), the template inert — when the load resolves, before any tick.
    expect(result.transportManager.stoppers.size).toBe(3);
    expect(initWorkPending()).toBe(false);
  });
});
