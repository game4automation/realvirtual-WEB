// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * stopper-push-lazy-live.test.ts — plan-2325: a LIVE change while the
 * simulation runs (a pushing stopper added by an editor op / Push switched on
 * in the inspector) is no load: nothing holds the running simulation for the
 * lazy push step. Ticks before the module arrived run without push, the first
 * tick after its arrival pushes with that tick's motion, nothing is caught up.
 * The load paths wait instead (`stopper-push-lazy.test.ts`,
 * `stopper-push-lazy-placement.test.ts`).
 *
 * Deliberately NO static import of the lazy modules — this file must see them
 * unloaded. (Vitest browser mode isolates test files.)
 */

import { describe, expect, it } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { loadStopperPush, RVTransportStopper, stopperPushModule } from '../src/core/engine/rv-transport-stopper';
import { whenRuntimeReplicasReady } from '../src/core/engine/rv-runtime-clone-replicas';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { constructComponentOnNode } from '../src/core/engine/rv-scene-loader';
import type { RVChain } from '../src/core/engine/rv-chain';
import { getComponentInstances } from '../src/core/engine/rv-component-registry';
import { chainHarness } from './chain-fixture';

const DT = 1 / 60;

describe('live switch: push acts from the first tick after the module arrived', () => {
  it('ticks before the module arrives do not push; the first tick after it does', async () => {
    expect(stopperPushModule()).toBeNull();
    const tm = new RVTransportManager();
    const scene = new Scene();
    tm.scene = scene;
    const muNode = new Object3D();
    muNode.position.set(0.1, 0.15, 0);
    scene.add(muNode);
    const mu = new RVMovingUnit(muNode, 'test', new Vector3(0.05, 0.05, 0.05));
    tm.mus.push(mu);
    const axis = new Object3D();
    axis.position.set(0, 0.15, 0);
    scene.add(axis);
    const stopper = new RVTransportStopper(axis);
    stopper.Size.set(20, 100, 200);
    stopper.init({ transportManager: tm } as never);
    tm.update(DT);
    stopper.Push = true; // the live switch (inspector edit ends in reapplyConfig)
    stopper.reapplyConfig(); // requests the module, holds nothing
    tm.update(DT);
    axis.position.x = 0.07; // front face 0.08 now overlaps the part (rear 0.05)
    tm.update(DT);
    expect(stopperPushModule()).toBeNull(); // still loading: synchronous ticks never wait
    expect(muNode.position.x).toBe(0.1);

    await loadStopperPush();
    expect(stopperPushModule()).not.toBeNull();
    axis.position.x = 0.08;
    tm.update(DT);
    expect(mu.aabb.min.x).toBeGreaterThanOrEqual(stopper.bounds.max.x);
    expect(mu.aabb.min.x - stopper.bounds.max.x).toBeLessThan(1e-3);
  });

  it('a chain built outside a load before the builder arrives gets its replicas on arrival', async () => {
    const h = chainHarness();
    const fields = { Enabled: true, Push: true, Center: { x: 0, y: 0, z: 0 }, Size: { x: 20, y: 100, z: 100 } };
    h.template.userData.realvirtual.TransportStopper = { ...fields };
    constructComponentOnNode(h.deps, h.template, 'TransportStopper', { ...fields });
    const data = h.chainExtras({ NumberOfElements: 3 });
    h.chain.userData.realvirtual = { Chain: data };
    const chain = constructComponentOnNode(h.deps, h.chain, 'Chain', data) as RVChain;
    const stoppersOn = (n: Object3D) => getComponentInstances(n).filter((i) => i instanceof RVTransportStopper);
    expect(chain.elements).toHaveLength(3);
    for (const e of chain.elements) expect(stoppersOn(e)).toHaveLength(0);
    expect(h.transportManager.stoppers.size).toBe(0);

    await whenRuntimeReplicasReady();
    for (const e of chain.elements) expect(stoppersOn(e)).toHaveLength(1);
    expect(h.transportManager.stoppers.size).toBe(3);
  });
});
