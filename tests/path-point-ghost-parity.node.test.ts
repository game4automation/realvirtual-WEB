// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node

/**
 * plan-2585 9.18 (F11, structural half): ONE ghost. Only `rv-pose-ghost.ts` clones bodies for a ghost
 * (no `new Mesh(` / ghost material in the robot ghost or the mechanism source), the robot ghost IS a pose
 * ghost, both use the same material (colour, opacity, rim, depth test, program key), and the new ghost
 * files are on demand only: in no startup graph (main, viewer, embed).
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Mesh, MeshBasicMaterial, Object3D, Scene, BoxGeometry, Matrix4 } from 'three';
import { RVPoseGhost } from '../src/core/engine/rv-pose-ghost';
import { RVRobotGhost } from '../src/core/engine/rv-robot-ghost';
import { eagerGraphPaths, REPO_ROOT as ROOT } from './helpers/static-import-graph';
import { readMainBootSources } from './helpers/main-boot-sources';
import { VIEWER_SOURCE_FILES } from './helpers/viewer-source-files';

const WEB = resolve(__dirname, '..'), PRIVATE = resolve(WEB, '../realvirtual-WebViewer-Private~');
const code = (file: string) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('one ghost (plan-2585 9.18)', () => {
  it('only rv-pose-ghost.ts clones bodies and builds the ghost material', () => {
    const files = [resolve(WEB, 'src/core/engine/rv-robot-ghost.ts'), resolve(PRIVATE, 'src/kinematic-mechanism/rv-mechanism-ghost-source.ts')];
    for (const file of files) {
      if (!existsSync(file)) continue;
      const text = code(file);
      expect(text, file).not.toMatch(/new Mesh\(/);
      expect(text, file).not.toMatch(/new MeshBasicMaterial\(/);
      expect(text, file).not.toMatch(/onBeforeCompile/);
    }
    const ghost = code(resolve(WEB, 'src/core/engine/rv-pose-ghost.ts'));
    expect(ghost).toMatch(/new Mesh\(/); expect(ghost).toMatch(/new MeshBasicMaterial\(/);
  });

  it('the robot ghost is a pose ghost with the identical material', () => {
    const scene = new Scene();
    const robot = new RVRobotGhost(scene), pose = new RVPoseGhost(scene);
    expect(robot).toBeInstanceOf(RVPoseGhost);
    const body = new Mesh(new BoxGeometry(), new MeshBasicMaterial()); scene.add(body); scene.updateMatrixWorld(true);
    pose.showPoses({ links: () => [body], pose: (_i, out) => !!out.copy(new Matrix4()), revision: () => 1 });
    let a: MeshBasicMaterial | null = null;
    pose.root.traverse((n: Object3D) => { if ((n as Mesh).isMesh) a = (n as Mesh).material as MeshBasicMaterial; });
    const b = (robot as unknown as { createGhostMaterial(): MeshBasicMaterial }).createGhostMaterial();
    expect(a).not.toBeNull();
    const look = (m: MeshBasicMaterial) => ({ color: m.color.getHex(), opacity: m.opacity, transparent: m.transparent,
      depthTest: m.depthTest, depthWrite: m.depthWrite, key: m.customProgramCacheKey() });
    expect(look(a!)).toEqual(look(b));
    pose.dispose(); robot.dispose();
  });

  it('the ghost files stay out of every startup graph', () => {
    const lazy = ['src/core/engine/rv-pose-ghost.ts', 'src/core/engine/rv-path-point-ghost-session.ts', 'src/core/engine/rv-path-visual.ts'];
    // Every file main and the viewer were split into is a graph root (shared readers, as reference-integrate-lazy).
    for (const entry of [...Object.keys(readMainBootSources().files), ...VIEWER_SOURCE_FILES, 'src/embed/index.ts']) {
      const graph = eagerGraphPaths(resolve(ROOT, entry));
      for (const file of lazy) expect(graph.some(f => f.endsWith(file)), `${file} in ${entry}`).toBe(false);
    }
  }, 120_000);
});
