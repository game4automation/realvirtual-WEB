// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect } from 'vitest';
import { Box3, PerspectiveCamera, Vector3 } from 'three';
import {
  expectActivityVerdict, expectVisibleVerdict, focusPose, projectBox,
} from '../scripts/tutorial/lib/framing-check.mjs';
import { PROBE_DEPS, gatherActivityRaw, gatherFocusRaw, gatherNodeBoundsRaw, probeSource } from '../scripts/tutorial/lib/page-probes.mjs';
import { parseTutorial } from '../scripts/tutorial/lib/tutorial-schema.mjs';
import { frameBudget } from '../scripts/tutorial/lib/tutorial-events.mjs';

/** A real three.js camera, so the matrices are the ones the page hands over. */
function camera(position: number[], target: number[], fov = 50, aspect = 16 / 9) {
  const cam = new PerspectiveCamera(fov, aspect, 0.1, 1000);
  cam.position.fromArray(position);
  cam.lookAt(new Vector3().fromArray(target));
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  return cam;
}
const rawOf = (cam: PerspectiveCamera, items: unknown[], missing: string[] = []) => {
  const view = cam.matrixWorld.clone().invert();
  return { camera: { view: [...view.elements], proj: [...cam.projectionMatrix.elements] }, items, missing };
};
const box = (path: string, min: number[], max: number[]) => ({ path, empty: false, min, max });

describe('framing-check: focusPose', () => {
  it('Test_FocusPose_ExplicitDistanceAndAngles_PlacesCameraOnSphere', () => {
    const pose = focusPose({ center: [10, 1, -2], radius: 1, fovDeg: 50, aspect: 16 / 9, distance: 4, azimuthDeg: 90, elevationDeg: 0 });
    expect(pose.position[0]).toBeCloseTo(14, 6);
    expect(pose.position[1]).toBeCloseTo(1, 6);
    expect(pose.position[2]).toBeCloseTo(-2, 6);
    expect(pose.target).toEqual([10, 1, -2]);
  });

  it('Test_FocusPose_NoDistance_FitsTheSubjectInsideTheFrustum', () => {
    const cam = camera([0, 0, 0], [0, 0, -1]);
    const pose = focusPose({ center: [0, 0, 0], radius: 2, fovDeg: 50, aspect: 16 / 9, azimuthDeg: 0, elevationDeg: 20 });
    const fitted = camera(pose.position, pose.target);
    const p = projectBox([-1.4, -1.4, -1.4], [1.4, 1.4, 1.4], ...viewProj(fitted));
    expect(p.overlapsView).toBe(true);
    expect(p.rect!.x0).toBeGreaterThan(-1);
    expect(p.rect!.y0).toBeGreaterThan(-1);
    expect(p.rect!.x1).toBeLessThan(1);
    expect(p.rect!.y1).toBeLessThan(1);
    void cam;
  });

  it('Test_FocusPose_OmittedAngles_KeepCurrentViewDirection', () => {
    const pose = focusPose({ center: [0, 0, 0], radius: 1, fovDeg: 50, aspect: 1, distance: 10, currentDir: [0, 0, 5] });
    expect(pose.position[2]).toBeCloseTo(10, 6);
    expect(pose.position[0]).toBeCloseTo(0, 6);
  });

  it('Test_FocusPose_BadInput_Throws', () => {
    expect(() => focusPose({ center: [0, 0], radius: 1, fovDeg: 50, aspect: 1 } as never)).toThrow(/center/);
    expect(() => focusPose({ center: [0, 0, 0], radius: 1, fovDeg: 50, aspect: 1, distance: -1 })).toThrow(/distance/);
  });
});

function viewProj(cam: PerspectiveCamera): [number[], number[]] {
  return [[...cam.matrixWorld.clone().invert().elements], [...cam.projectionMatrix.elements]];
}

describe('framing-check: projectBox', () => {
  it('Test_ProjectBox_BoxAheadOfCamera_CoversPartOfTheScreen', () => {
    const cam = camera([0, 0, 10], [0, 0, 0]);
    const p = projectBox([-1, -1, -1], [1, 1, 1], ...viewProj(cam));
    expect(p.inFront && p.overlapsView).toBe(true);
    expect(p.fraction).toBeGreaterThan(0.01);
    expect(p.fraction).toBeLessThan(0.2);
  });

  it('Test_ProjectBox_BoxBehindCamera_NotInFront', () => {
    const cam = camera([0, 0, 10], [0, 0, 0]);
    const p = projectBox([-1, -1, 20], [1, 1, 22], ...viewProj(cam));
    expect(p.inFront).toBe(false);
    expect(p.fraction).toBe(0);
  });

  it('Test_ProjectBox_BoxToTheSide_OutsideView', () => {
    const cam = camera([0, 0, 10], [0, 0, 0]);
    const p = projectBox([100, -1, -1], [102, 1, 1], ...viewProj(cam));
    expect(p.overlapsView).toBe(false);
    expect(p.fraction).toBe(0);
  });

  it('Test_ProjectBox_BoxReachingBehindCamera_IsJudgedByItsVisiblePart', () => {
    const cam = camera([0, 0, 0], [0, 0, -1]);
    const p = projectBox([-1, -1, -5], [1, 1, 5], ...viewProj(cam));
    expect(p.inFront).toBe(true);
    expect(p.overlapsView).toBe(true);
    expect(p.fraction).toBeGreaterThan(0.5);
  });
});

describe('framing-check: expectVisibleVerdict', () => {
  const cam = camera([0, 3, 12], [0, 1, 0]);

  it('Test_ExpectVisible_SubjectInView_Ok', () => {
    const raw = rawOf(cam, [box('PalletYard/Stapler_1', [-2, 0, -2], [2, 2, 2])]);
    const v = expectVisibleVerdict(raw, { minScreenFraction: 0.05 });
    expect(v.verdict).toBe('ok');
    expect(v.unionFraction).toBeGreaterThan(0.05);
  });

  // The failure Thomas hit: a camera on an empty path ring. The ring is an empty node.
  it('Test_ExpectVisible_NodeWithoutBounds_Fails', () => {
    const raw = rawOf(cam, [{ path: 'PalletYard/PathRing', empty: true }]);
    const v = expectVisibleVerdict(raw);
    expect(v.verdict).toBe('fail');
    expect(v.reason).toMatch(/PathRing.*no geometry bounds/);
  });

  it('Test_ExpectVisible_SubjectOutsideView_Fails', () => {
    const raw = rawOf(cam, [box('Hall/Far', [200, 0, 0], [204, 2, 4])]);
    const v = expectVisibleVerdict(raw);
    expect(v.verdict).toBe('fail');
    expect(v.reason).toMatch(/Hall\/Far.*outside the camera view/);
  });

  it('Test_ExpectVisible_SubjectBehindCamera_Fails', () => {
    const raw = rawOf(cam, [box('Hall/Behind', [-1, 0, 30], [1, 2, 32])]);
    expect(expectVisibleVerdict(raw).reason).toMatch(/behind the camera/);
  });

  it('Test_ExpectVisible_TooSmall_FailsWithPercentages', () => {
    const raw = rawOf(cam, [box('Hall/Tiny', [-0.1, 0, -0.1], [0.1, 0.2, 0.1])]);
    const v = expectVisibleVerdict(raw, { minScreenFraction: 0.05 });
    expect(v.verdict).toBe('fail');
    expect(v.reason).toMatch(/covers [0-9.]+ % of the screen, expected at least 5.0 %/);
  });

  it('Test_ExpectVisible_MissingNode_Fails', () => {
    const v = expectVisibleVerdict(rawOf(cam, [], ['Nope/Station']));
    expect(v.verdict).toBe('fail');
    expect(v.reason).toMatch(/'Nope\/Station' does not exist/);
  });

  it('Test_ExpectVisible_RequireAll_OneBadNodeFails_RequireAny_OneGoodNodePasses', () => {
    const raw = rawOf(cam, [box('A', [-2, 0, -2], [2, 2, 2]), box('B', [200, 0, 0], [204, 2, 4])]);
    expect(expectVisibleVerdict(raw, { require: 'all' }).verdict).toBe('fail');
    expect(expectVisibleVerdict(raw, { require: 'any' }).verdict).toBe('ok');
  });
});

describe('framing-check: expectActivityVerdict', () => {
  const cam = camera([0, 3, 12], [0, 1, 0]);
  const agv = (id: string, x: number) => ({ id, min: [x - 1, 0, -1], max: [x + 1, 1.5, 1] });

  it('Test_ExpectActivity_EnoughVehiclesInView_Ok', () => {
    const v = expectActivityVerdict(rawOf(cam, [agv('a', -2), agv('b', 0), agv('c', 2)]) as never, { kind: 'vehicle', minCount: 3 });
    expect(v).toMatchObject({ verdict: 'ok', present: 3, inViewCount: 3 });
  });

  it('Test_ExpectActivity_VehiclesPresentButOutOfView_Fails', () => {
    const v = expectActivityVerdict(rawOf(cam, [agv('a', 300), agv('b', 320)]) as never, { kind: 'vehicle', minCount: 1 });
    expect(v.verdict).toBe('fail');
    expect(v.reason).toMatch(/found 0 in view of 2 present/);
  });

  it('Test_ExpectActivity_InViewFalse_CountsPresenceOnly', () => {
    const v = expectActivityVerdict(rawOf(cam, [agv('a', 300)]) as never, { kind: 'vehicle', minCount: 1, inView: false });
    expect(v.verdict).toBe('ok');
  });

  it('Test_ExpectActivity_NoUnitsAtAll_FailsWithHint', () => {
    const v = expectActivityVerdict(rawOf(cam, []) as never, { kind: 'mu', minCount: 2 });
    expect(v.verdict).toBe('fail');
    expect(v.reason).toMatch(/no moving units in the scene/);
  });
});

/** A fake viewer with the exact surface the probes use. */
function fakeViewer(nodes: Record<string, { box?: Box3; components?: Record<string, unknown> }>) {
  const cam = camera([0, 3, 12], [0, 1, 0]);
  const objects = Object.fromEntries(Object.entries(nodes).map(([path, n]) => [path, { path, userData: { realvirtual: n.components ?? {} }, box: n.box }]));
  return {
    camera: cam,
    controls: { target: new Vector3(0, 1, 0) },
    registry: {
      getNode: (p: string) => objects[p],
      forEachNode: (cb: (p: string, n: unknown) => void) => { for (const [p, o] of Object.entries(objects)) cb(p, o); },
    },
    computeNodeBounds: ([n]: Array<{ box?: Box3 }>) => n.box ?? new Box3(),
  };
}

describe('page-probes (fake viewer)', () => {
  const viewer = fakeViewer({
    'Yard/Stapler_1': { box: new Box3(new Vector3(-1, 0, -1), new Vector3(1, 1.5, 1)), components: { Agv: {} } },
    'Yard/Stapler_2': { box: new Box3(new Vector3(300, 0, 0), new Vector3(302, 1, 2)), components: { AgvBehavior: {} } },
    'Yard/Ring': { components: {} },
    'Yard/Shelf': { box: new Box3(new Vector3(3, 0, 0), new Vector3(4, 2, 1)) },
  });

  it('Test_GatherNodeBounds_ExactGlobAndMissing', () => {
    const raw = gatherNodeBoundsRaw({ paths: ['Yard/Ring', 'Yard/Stapler_*', 'Yard/Nope'] }, viewer as never);
    expect(raw.items.map((i: { path: string }) => i.path)).toEqual(['Yard/Ring', 'Yard/Stapler_1', 'Yard/Stapler_2']);
    expect(raw.items[0].empty).toBe(true);
    expect(raw.missing).toEqual(['Yard/Nope']);
    expect(raw.camera.view).toHaveLength(16);
  });

  it('Test_GatherFocus_UnionBoundsAndCurrentDirection', () => {
    const raw = gatherFocusRaw({ paths: ['Yard/Stapler_1', 'Yard/Shelf'] }, viewer as never);
    expect(raw.min).toEqual([-1, 0, -1]);
    expect(raw.max).toEqual([4, 2, 1]);
    expect(raw.currentDir).toEqual([0, 2, 12]);
    expect(raw.fovDeg).toBe(50);
  });

  // The page gets the probe as SOURCE TEXT: a probe that calls a module-level helper dies there with a
  // ReferenceError (found in the first real take). Evaluate the serialised form, as the page does.
  it('Test_ProbeSource_SerialisedFocusProbe_RunsWithoutModuleScope', () => {
    (globalThis as { window?: unknown }).window = { viewer };
    try {
      const src = probeSource(gatherFocusRaw, { paths: ['Yard/Shelf'] }, PROBE_DEPS.gatherFocusRaw());
      const raw = (0, eval)(src);
      expect(raw.min).toEqual([3, 0, 0]);
    } finally {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  it('Test_GatherActivity_Vehicles_OnlyAgvNodesWithBounds', async () => {
    const raw = await gatherActivityRaw({ kind: 'vehicle' }, viewer as never);
    expect(raw.items.map((i: { id: string }) => i.id)).toEqual(['Yard/Stapler_1', 'Yard/Stapler_2']);
    const narrowed = await gatherActivityRaw({ kind: 'vehicle', among: 'Yard/Stapler_1' }, viewer as never);
    expect(narrowed.items).toHaveLength(1);
  });

  it('Test_GatherActivity_Mus_ReadsTransportStatusBounds', async () => {
    (globalThis as { window?: unknown }).window = {
      __rvRecording: {
        execute: async () => ({ ok: true, value: { mus: [{ id: 7, bounds: { min: [0, 0, 0], max: [1, 1, 1] } }, { id: 8 }] } }),
      },
    };
    try {
      const raw = await gatherActivityRaw({ kind: 'mu' }, viewer as never);
      expect(raw.items).toEqual([{ id: '7', min: [0, 0, 0], max: [1, 1, 1] }]);
      expect(raw.queryError).toBeNull();
    } finally {
      delete (globalThis as { window?: unknown }).window;
    }
  });
});

describe('storyboard schema: camera focus and content checks', () => {
  const base = (actions: unknown[]) => ({
    $schema: 'rv-tutorial/1', id: 'x', title: 'x', url: '/',
    steps: [{ id: 's1', actions }],
  });

  it('Test_Schema_CameraCoordinates_StillParses', () => {
    const s = parseTutorial(base([{ type: 'camera', position: [1, 2, 3], target: [0, 0, 0] }]));
    expect(s.steps[0].actions[0]).toMatchObject({ type: 'camera', position: [1, 2, 3], durationSec: 0.6 });
  });

  it('Test_Schema_CameraFocus_StringBecomesList', () => {
    const s = parseTutorial(base([{ type: 'camera', focus: 'PalletYard/Stapler_1', distance: 4, azimuth: 30, elevation: 20 }]));
    expect(s.steps[0].actions[0]).toMatchObject({ focus: ['PalletYard/Stapler_1'], distance: 4, azimuth: 30, elevation: 20, fill: 1 });
  });

  it('Test_Schema_CameraFocusAndCoordinates_Refused', () => {
    expect(() => parseTutorial(base([{ type: 'camera', focus: 'A', position: [0, 0, 0], target: [1, 1, 1] }]))).toThrow(/either 'focus'/);
    expect(() => parseTutorial(base([{ type: 'camera' }]))).toThrow(/needs 'position'/);
    expect(() => parseTutorial(base([{ type: 'camera', position: [0, 0, 0], target: [1, 1, 1], azimuth: 3 }]))).toThrow(/belong to the 'focus' form/);
  });

  it('Test_Schema_ExpectVisible_DefaultsAndList', () => {
    const s = parseTutorial(base([{ type: 'expectVisible', nodes: ['A', 'B'] }]));
    expect(s.steps[0].actions[0]).toMatchObject({ nodes: ['A', 'B'], minScreenFraction: 0.05, require: 'all' });
  });

  it('Test_Schema_ExpectActivity_Defaults', () => {
    const s = parseTutorial(base([{ type: 'expectActivity', kind: 'vehicle' }]));
    expect(s.steps[0].actions[0]).toMatchObject({ kind: 'vehicle', minCount: 1, inView: true });
    expect(() => parseTutorial(base([{ type: 'expectActivity', kind: 'mu', among: 'X' }]))).toThrow(/vehicle/);
    expect(() => parseTutorial(base([{ type: 'expectActivity', kind: 'robot' }]))).toThrow();
  });

  it('Test_Schema_UnboundPickReferenceInFocus_Refused', () => {
    expect(() => parseTutorial(base([{ type: 'camera', focus: '$agv' }]))).toThrow(/unbound reference/);
    const ok = parseTutorial(base([
      { type: 'pick', rule: 'moving-vehicle', among: 'Y/*', as: 'agv' },
      { type: 'camera', focus: '$agv' },
      { type: 'expectVisible', nodes: '$agv' },
    ]));
    expect(ok.steps[0].actions).toHaveLength(3);
  });

  it('Test_FrameBudget_ContentChecksAddNoFrames', () => {
    const withChecks = parseTutorial(base([{ type: 'camera', focus: 'A' }, { type: 'expectVisible', nodes: 'A' }, { type: 'expectActivity', kind: 'mu' }]));
    const without = parseTutorial(base([{ type: 'camera', focus: 'A' }]));
    expect(frameBudget(withChecks, 30)).toEqual(frameBudget(without, 30));
  });
});
