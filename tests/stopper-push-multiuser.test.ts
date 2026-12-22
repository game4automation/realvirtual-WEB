// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * stopper-push-multiuser.test.ts — plan-2325 Test 9.4b (F13).
 *
 * `TransportStopper.Push` runs only under local motion authority. A multiuser
 * follower (active follower mode) switches it off like Sources, Sinks and Zones —
 * also for stoppers created later in the session. Authority remains remote until
 * document navigation; model cleanup never resumes local stopper pushes.
 * Driven through the real applier sync / model-clear path with a fake viewer, as in
 * `multiuser-mirror-spawn.test.ts`.
 */

import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadStopperPush } from '../src/core/engine/rv-transport-stopper';
import { whenRuntimeReplicasReady } from '../src/core/engine/rv-runtime-clone-replicas';
import { Object3D, Scene, Vector3 } from 'three';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVTransportStopper } from '../src/core/engine/rv-transport-stopper';
import { muApplierFixture } from './helpers/mu-applier-fixture';

// plan-2325: the push step and the replica builder are lazy modules — load them once up front.
beforeAll(async () => { await loadStopperPush(); await whenRuntimeReplicasReady(); });

const DT = 1 / 60;
const managers: RVTransportManager[] = [];
const fixtures: ReturnType<typeof muApplierFixture>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.dispose(); for (const tm of managers.splice(0)) tm.reset(true); });

function setup() {
  const scene = new Scene();
  const tm = new RVTransportManager();
  tm.scene = scene;
  managers.push(tm);
  const f = muApplierFixture({ tm, root: scene }); fixtures.push(f);
  return { tm, f, scene };
}

function addMU(tm: RVTransportManager, name: string, x: number): RVMovingUnit {
  const node = new Object3D();
  node.name = name;
  node.position.set(x, 0.15, 0);
  const mu = new RVMovingUnit(node, 'src', new Vector3(0.05, 0.05, 0.05));
  tm.mus.push(mu);
  return mu;
}

function addStopper(tm: RVTransportManager, x: number): { stopper: RVTransportStopper; axis: Object3D } {
  const axis = new Object3D();
  axis.position.set(x, 0.15, 0);
  const stopper = new RVTransportStopper(axis);
  stopper.Size.set(20, 100, 200);
  stopper.Push = true;
  tm.stoppers.add(stopper);
  return { stopper, axis };
}

async function sync(f: ReturnType<typeof muApplierFixture>) {
  f.mode.enter();
  await f.apply(f.sender.snapshot());
  await f.apply(f.sender.muSync({ mus: [] }));
}

describe('9.4b TransportStopper.Push under multiuser authority', () => {
  it('a follower never pushes, including stoppers created later', async () => {
    const { tm, f } = setup();
    const mu = addMU(tm, 'Part_1', 0.3);
    const { axis } = addStopper(tm, 0);
    tm.update(DT);

    await sync(f);
    expect(tm.stopperPushEnabled).toBe(false);
    for (let i = 0; i < 30; i++) { axis.position.x += 0.02; tm.update(DT); }
    expect(mu.getWorldPosition(new Vector3()).x).toBeCloseTo(0.3, 9);

    // A replica / stopper created later in the session follows the manager switch.
    const late = addStopper(tm, 0.1);
    tm.update(DT);
    late.axis.position.x = 0.5;
    tm.update(DT);
    expect(mu.getWorldPosition(new Vector3()).x).toBeCloseTo(0.3, 9);
    tm.stoppers.delete(late.stopper);
  });

  it('reconnect and a model switch inside the session stay without phantom push', async () => {
    const { tm, f } = setup();
    addMU(tm, 'Part_1', 0.3);
    addStopper(tm, 0);
    tm.update(DT);
    await sync(f);
    f.mode.clearModel();
    // Reconnect retains follower authority before the next sync.
    await sync(f);
    expect(tm.stopperPushEnabled).toBe(false);

    // Model switch inside the session: the manager is torn down and refilled.
    tm.reset(true);
    const mu = addMU(tm, 'Part_1', 0.3);
    const { axis } = addStopper(tm, 0);
    tm.update(DT);
    await sync(f);
    axis.position.x = 0.6;
    tm.update(DT);
    expect(mu.getWorldPosition(new Vector3()).x).toBeCloseTo(0.3, 9);
  });
});
