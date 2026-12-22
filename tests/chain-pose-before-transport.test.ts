// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * chain-pose-before-transport.test.ts — plan-2325 Test 9.8 (Phase 3).
 *
 * The chain element poses are applied at the END of the drive stage, before the
 * transport step of the same tick: a `TransportStopper` riding an element (a
 * pushing chain dog) sees THIS tick's pose in the transport step — not the pose
 * of the previous tick, which would leave a pushed part one tick (1.9 mm at
 * 114 mm/s) behind the drawn dog. Driven through the real `ContinuousRunner`
 * tick (drives → transport → behaviors → visuals).
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { loadStopperPush } from '../src/core/engine/rv-transport-stopper';
import { whenRuntimeReplicasReady } from '../src/core/engine/rv-runtime-clone-replicas';
import { Vector3 } from 'three';
import { constructComponentOnNode } from '../src/core/engine/rv-scene-loader';
import type { RVChain } from '../src/core/engine/rv-chain';
import { RVTransportStopper } from '../src/core/engine/rv-transport-stopper';
import { CoreSubsystems, type CoreSubsystemsHost } from '../src/core/engine/rv-core-subsystems';
import { ContinuousRunner } from '../src/core/material-flow/continuous-runner';
import { getComponentInstances } from '../src/core/engine/rv-component-registry';
import { chainHarness } from './chain-fixture';

// plan-2325: the push step and the replica builder are lazy modules — load them once up front.
beforeAll(async () => { await loadStopperPush(); await whenRuntimeReplicasReady(); });

const DT = 1 / 60;
const STEP_MM = 1.9;

describe('9.8 chain pose before transport', () => {
  it('the stopper box seen by the transport step is the element pose of the same tick', () => {
    const h = chainHarness();
    const fields = { Enabled: true, Push: true, Center: { x: 0, y: 0, z: 0 }, Size: { x: 20, y: 100, z: 100 } };
    h.template.userData.realvirtual.TransportStopper = { ...fields };
    constructComponentOnNode(h.deps, h.template, 'TransportStopper', { ...fields });
    const data = h.chainExtras({ NumberOfElements: 1 });
    h.chain.userData.realvirtual = { Chain: data };
    const chain = constructComponentOnNode(h.deps, h.chain, 'Chain', data) as RVChain;
    const replica = getComponentInstances(chain.elements[0]).find((i) => i instanceof RVTransportStopper) as RVTransportStopper;
    expect(replica).toBeDefined();

    const host: CoreSubsystemsHost = {
      isConnected: false,
      playback: null, logicEngine: null, ikPaths: [], replayRecordings: [],
      drives: [{
        isRunning: true, positionOverwrite: false, jogForward: true,
        jogBackward: false, isTransportSurface: false,
        update: () => { h.drive.currentPosition += STEP_MM; },
      }],
      transportManager: h.transportManager, tankFillManager: null, pipeFlowManager: null,
      gizmoManager: { tick: () => false },
      lampManager: null, energyChainManager: null,
      chainManager: h.chainManager,
      collisionManager: null,
      markRenderDirty: () => {},
      markShadowsDirty: () => {},
    };
    const core = new CoreSubsystems(host);
    // Record the stopper box the transport step itself reads.
    const seenZ: number[] = [];
    const transport = {
      update(dt: number) {
        h.transportManager.update(dt);
        seenZ.push((replica.bounds.min.z + replica.bounds.max.z) / 2);
      },
      reset() { h.transportManager.reset(); },
    };
    const runner = new ContinuousRunner(transport, { tick() {} }, core);

    for (let i = 0; i < 10; i++) runner.tick(DT);

    // Straight spline along +Z from the chain origin: the element centre is the
    // drive position of THIS tick (mm → m), never the previous one.
    for (let i = 0; i < seenZ.length; i++) {
      expect(seenZ[i]).toBeCloseTo(((i + 1) * STEP_MM) / 1000, 9);
    }
    const centre = chain.elements[0].getWorldPosition(new Vector3());
    expect(centre.z).toBeCloseTo((10 * STEP_MM) / 1000, 9);
  });
});
