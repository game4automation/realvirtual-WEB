// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2516 S3 â€” a model with path points (IKTarget) but no RobotIK of its own
 * activates the robot tools before prepare/bake, as the main model and as a
 * placement, so the point's required transform-commit participant exists before
 * the first move. Uses the REAL activation list of `robot-quick-program` with a
 * fixture body (the real body needs a full viewer). A failing activation leaves
 * moves refused with the declared reason.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Scene } from 'three';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { FeatureLoader, type FeatureDefinition } from '../src/core/rv-feature-loader';
import { PlacementInstancer } from '../src/core/engine/rv-placement-instancer';
import { defineRobotQuickProgramFeature } from '../src/features/robot-quick-program.register';
import { registerTransformCommitParticipant, transformCommitMatchesOn } from '../src/core/engine/rv-transform-commit-participants';
import type { RVViewer } from '../src/core/rv-viewer';
// plan-2527: this test covers the point-gizmo function itself (development stage), i.e. the dev/beta audience.
vi.hoisted(() => { Object.defineProperty(globalThis, '__RV_RELEASED_GATES__', { value: ['robot.pointGizmo'], configurable: true, writable: true }); });

const offs: Array<() => void> = [];
afterEach(() => { offs.splice(0).forEach(f => f()); });

function pointsOnly(): Group {
  const root = new Group(); root.name = 'Cell';
  const point = new Group(); point.name = 'P1';
  point.userData.realvirtual = { IKTarget: { AxisPos: [1, 2, 3, 4, 5, 6] } };
  root.add(point);
  return root;
}

/** The real robot-tools definition, with a body that only registers the participant. */
function robotTools(fail = false) {
  let definition: FeatureDefinition | null = null;
  defineRobotQuickProgramFeature({ define: (d: FeatureDefinition) => { definition = d; } } as unknown as FeatureLoader);
  const fl = new FeatureLoader({} as RVViewer);
  const load = vi.fn(async () => {
    if (fail) throw new Error('body failed to load');
    return { activate: () => { offs.push(registerTransformCommitParticipant('IKTarget', { expand: () => [] })); } };
  });
  fl.define({ ...definition!, load });
  return { fl, load };
}

const participantOf = (root: Group) => transformCommitMatchesOn(root.getObjectByName('P1')!)?.[0];

describe('plan-2516 S3: IKTarget without RobotIK activates the robot tools before bake', () => {
  it('main model: activated by component:IKTarget during the load', async () => {
    const { fl, load } = robotTools();
    const scene = new Scene();
    const result = await loadGLB('points.glb', scene, {
      data: (await objectToGlb(pointsOnly())).slice(0), loadKinematicsSidecar: false,
      bakeRegistry: new BakeRegistry(), bakePickPort: createPickBuildPort({ createWorker: () => null }), features: fl,
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(fl.isActive('robot-quick-program')).toBe(true);
    const point = scene.getObjectByName('P1') ?? result.root?.getObjectByName?.('P1');
    expect(point && transformCommitMatchesOn(point)?.[0]?.participant).toBeTruthy();
  });

  it('placement: activated before the placement bakes', async () => {
    const { fl, load } = robotTools();
    const registry = new BakeRegistry();
    const root = pointsOnly();
    const instancer = new PlacementInstancer({
      bakeRegistry: () => registry,
      loader: { loadAsync: async () => ({ scene: root }) } as unknown as GLTFLoader,
      pickPort: () => createPickBuildPort({ createWorker: () => null }),
      ensureComponentTypes: (types) => fl.ensureForComponentTypes(types),
    });
    try {
      expect(fl.isActive('robot-quick-program')).toBe(false);
      await instancer.resolveBaked({ catalogId: 'cat:points', glbUrl: 'blob:points' });
      expect(load).toHaveBeenCalledTimes(1);
      expect(participantOf(root)?.participant).toBeTruthy();
    } finally { registry.releaseAll(); instancer.dispose(); }
  });

  it('a failed activation leaves the point refused with the declared reason, never moved without its values', async () => {
    const { fl } = robotTools(true);
    await expect(fl.ensureForComponentTypes(['IKTarget'])).rejects.toThrow();
    const match = participantOf(pointsOnly());
    expect(match?.participant).toBeNull();
    expect(match?.declaration?.loadingReason).toBe('Robot tools are loading');
  });
});
