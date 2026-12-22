// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Added before implementation; execution is intentionally deferred on this machine.
import { describe, expect, it } from 'vitest';
import { Matrix4, Vector3 } from 'three';
import { resolve } from 'node:path';
import { defineIkPathVisualizerFeature } from '../src/features/ik-path-visualizer.register';
import { defineRobotQuickProgramFeature } from '../src/features/robot-quick-program.register';
import type { FeatureLoader } from '../src/core/rv-feature-loader';
import { motionTargetMarkerGrid, motionTargetMarkerOffset } from '../src/core/engine/rv-motion-target-marker-grid';
import { eagerGraphPaths, norm, REPO_ROOT } from './helpers/static-import-graph';

describe('MotionTarget markers: activation and lazy boundary', () => {
  it('declares both drawing and pointer tools for a MotionTarget-only model', () => {
    const definitions: Array<{ id: string; activation: readonly string[] }> = [];
    const features = { define: (d: typeof definitions[number]) => definitions.push(d) } as unknown as FeatureLoader;
    defineIkPathVisualizerFeature(features);
    defineRobotQuickProgramFeature(features);
    for (const id of ['ik-path-visualizer', 'robot-quick-program']) {
      expect(definitions.find(d => d.id === id)?.activation).toContain('component:MotionTarget');
    }
  });

  it('keeps marker geometry and labels out of the eager graph', () => {
    const files = ['rv-motion-target-markers.ts', 'rv-motion-target-marker-grid.ts', 'rv-robot-point-reach.ts'];
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const graph = eagerGraphPaths(resolve(REPO_ROOT, entry));
      for (const file of files) expect(graph.includes(norm(resolve(REPO_ROOT, 'src/core/engine', file)))).toBe(false);
    }
    const lazy = eagerGraphPaths(resolve(REPO_ROOT, 'src/features/ik-path-visualizer.body.ts'));
    for (const file of files) expect(lazy).toContain(norm(resolve(REPO_ROOT, 'src/core/engine', file)));
  });
});

describe('MotionTarget grid: documented Private formula parity without a tier import', () => {
  it('uses X-fastest indexing, Unity X reflection and physical mm under scale, shear and mirroring', () => {
    // Independent oracle: columns X=(2,0,0), Y=(1,3,0), Z=(4,2,-5)
    // Gram-Schmidt gives (+X,+Y,-Z). k=11 => (ix,iy,iz)=(2,1,1).
    const world = new Matrix4().set(2, 1, 4, 9, 0, 3, 2, 8, 0, 0, -5, 7, 0, 0, 0, 1);
    const grid = motionTargetMarkerGrid({ CountX: 3, CountY: 2, CountZ: 2, Pitch: { x: 100, y: 200, z: 300 } });
    expect(grid.points).toBe(12);
    const out = new Vector3();
    expect(motionTargetMarkerOffset(world, grid, 11, out)).toBe(out);
    expect(out.x).toBeCloseTo(-.2, 12); expect(out.y).toBeCloseTo(.2, 12); expect(out.z).toBeCloseTo(-.3, 12);
    expect(motionTargetMarkerOffset(world, grid, 0, out).length()).toBe(0);
    expect(world.elements.slice(12, 15)).toEqual([9, 8, 7]);
  });

  it('defaults legacy targets to one point and refuses invalid or oversized grids safely', () => {
    expect(motionTargetMarkerGrid({}).points).toBe(1);
    for (const data of [
      { CountX: 65 }, { CountX: 2.5 }, { CountX: 0 },
      { CountX: 2, Pitch: { x: 0 } }, { Pitch: { z: Infinity } },
    ]) expect(motionTargetMarkerGrid(data).points).toBe(1);
    expect(motionTargetMarkerGrid({ CountX: 8, CountZ: 8, Pitch: { x: 10, z: 10 } }).points).toBe(64);
  });
});
