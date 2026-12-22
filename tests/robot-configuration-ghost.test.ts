// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BoxGeometry, Group, Matrix4, Mesh, MeshBasicMaterial, Quaternion, Scene, Vector3 } from 'three';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import { EMPTY_SNAPSHOT, type SelectionSnapshot } from '../src/core/engine/rv-selection-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVDrive } from '../src/core/engine/rv-drive';
import { DriveDirection } from '../src/core/engine/rv-coordinate-utils';
import { chainFromAxisDrives } from '../src/core/engine/rv-robot-chain';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { RVRobotGhost } from '../src/core/engine/rv-robot-ghost';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import type { RobotTools } from '../src/core/engine/rv-robot-tools-types';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { IKSolution } from '../src/core/engine/rv-ik-solver';
import type { IKTargetEditCandidate as IKEditCandidate } from '../src/core/engine/rv-external-axis-types';
import type { RVViewer } from '../src/core/rv-viewer';
import { ikEditStore, type IKEditController } from '../src/core/hmi/ik-edit-store';
import { popoverContentRegistry } from '../src/core/hmi/popover-store';
import '../src/core/hmi/IKTargetQuickEdit';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';

beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));

// Regression written before the implementation: the original snapshot preview
// calls applyAngles twice and leaves positionOverwrite=true on every drive.
type PreviewProbe = {
  viewer: RVViewer; active: IKEditCandidate; candidates: IKEditCandidate[];
  _activeSolutions: number[][]; _activeSolutionIdx: number;
  mayEdit(c: IKEditCandidate): boolean; refreshStepperSolutions(c: IKEditCandidate): void;
  solveFor(c: IKEditCandidate, warmStart: readonly number[] | null): IKSolution[] | null;
  previewSolution(dir: 1 | -1 | null): void;
  controller: IKEditController;
  onSelection(snapshot: SelectionSnapshot): void;
};
const cleanups: Array<() => void> = [];
afterEach(() => { cleanup(); cleanups.splice(0).reverse().forEach(fn => fn()); ikEditStore.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function setup() {
  const previousTools = robotTools.current;
  const createGhost = vi.fn((scene: Scene) => new RVRobotGhost(scene));
  robotTools.current = { solutionGhost: createGhost, release: () => {}, selection: () => [], refusal: () => undefined } as unknown as RobotTools;
  cleanups.push(() => { robotTools.current = previousTools; });
  const scene = new Scene(), root = new Group(); scene.add(root);
  const drives: RVDrive[] = [];
  let parent = root;
  for (let i = 0; i < 6; i++) {
    const node = new Group(); node.name = `A${i + 1}`; node.position.y = .2; parent.add(node);
    const mesh = new Mesh(new BoxGeometry(.08, .15, .08), new MeshBasicMaterial()); node.add(mesh);
    cleanups.push(() => { mesh.geometry.dispose(); (mesh.material as MeshBasicMaterial).dispose(); });
    const drive = new RVDrive(node); drive.Direction = DriveDirection.RotationZ; drive.initDrive(); drives.push(drive);
    parent = node;
  }
  scene.updateMatrixWorld(true);
  const chain = chainFromAxisDrives(root, drives, null)!;
  const robot = { node: root, getAxisDrives: () => drives, getJointChain: () => chain } as unknown as RVRobotIK;
  const candidate = { robot, drives, node: new Group() } as unknown as IKEditCandidate;
  const plugin = new IKTargetEditPlugin(), probe = plugin as unknown as PreviewProbe;
  probe.viewer = { scene } as RVViewer; probe.active = candidate; probe.candidates = [candidate];
  probe._activeSolutions = [[0, 0, 0, 0, 0, 0], [40, -30, 20, 10, -20, 15], [-20, 10, 30, -40, 25, 5]];
  probe._activeSolutionIdx = 0;
  vi.spyOn(probe, 'mayEdit').mockReturnValue(true);
  vi.spyOn(probe, 'refreshStepperSolutions').mockImplementation(() => {});
  cleanups.push(() => plugin.dispose());
  return { scene, root, drives, robot, plugin, probe, chain, createGhost };
}
function driveState(drives: RVDrive[]) {
  return drives.map(d => ({ currentPosition: d.currentPosition, targetPosition: d.targetPosition,
    positionOverwrite: d.positionOverwrite, isRunning: d.isRunning, matrix: d.node.matrix.toArray() }));
}

describe('configuration stepper ghost', () => {
  it('reports joint-limit rejections on explicit stepper refresh, only when the rejected count changes', () => {
    const r = robotEditorRig(), a = r.robots[0], probe = r.plugin as unknown as PreviewProbe;
    cleanups.push(r.dispose);
    a.target.node.name = 'LimitPoint';
    ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [], solveCobot: () => [
      { angles: [0, 0, 0, 0, 0, 0], reachable: true },
      { angles: [40, -30, 20, 10, -20, 15], reachable: true },
    ] });
    cleanups.push(() => { ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); });
    r.select(r.registry.getPathForNode(a.target.node)!);
    const note = vi.spyOn(console, 'info').mockImplementation(() => {});
    Object.assign(a.drives[0], { UseLimits: true, LowerLimit: -10, UpperLimit: 10 });
    const before = driveState(a.drives);
    probe.refreshStepperSolutions(probe.active);
    expect(probe._activeSolutions).toEqual([[0, 0, 0, 0, 0, 0]]);
    expect(note).toHaveBeenCalledTimes(1);
    expect(note).toHaveBeenLastCalledWith(expect.stringContaining('1 of 2 IK configuration(s) discarded at "LimitPoint": joint limits of A1'));
    probe.refreshStepperSolutions(probe.active); expect(note).toHaveBeenCalledTimes(1);
    a.drives[0].UpperLimit = 50; probe.refreshStepperSolutions(probe.active);
    expect(probe._activeSolutions).toHaveLength(2);
    a.drives[0].UpperLimit = 10; probe.refreshStepperSolutions(probe.active);
    expect(note).toHaveBeenCalledTimes(2); expect(driveState(a.drives)).toEqual(before);
  });
  it('previewing either neighbour and leaving hover never writes a real drive', () => {
    const w = setup(), before = driveState(w.drives);
    const writes = w.drives.map(d => vi.spyOn(d, 'applyToNode'));
    w.probe.previewSolution(1);
    expect(driveState(w.drives)).toEqual(before);
    const ghost = w.scene.children.find(n => n.userData._highlightOverlay)!;
    const expectNeighbour = (index: number) => {
      const fk = chainFk(w.chain, w.probe._activeSolutions[index]);
      fk.frames.forEach((frame, i) => {
        const expected = new Matrix4().compose(new Vector3(...frame.pos), new Quaternion(...frame.quat), new Vector3(1, 1, 1));
        const actual = ghost.getObjectByName(`A${i + 1}`)!.matrixWorld;
        actual.elements.forEach((value, j) => expect(value).toBeCloseTo(expected.elements[j], 8));
      });
    };
    expectNeighbour(1);
    w.probe.previewSolution(-1);
    expect(driveState(w.drives)).toEqual(before);
    expectNeighbour(2);
    w.probe.previewSolution(null);
    expect(driveState(w.drives)).toEqual(before);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  });

  it('reuses the arm, poses the neighbouring configuration, and clears on model removal', () => {
    const w = setup();
    expect(w.createGhost).not.toHaveBeenCalled();
    w.probe.previewSolution(1);
    expect(w.createGhost).toHaveBeenCalledExactlyOnceWith(w.scene);
    const ghost = w.scene.children.find(n => n.userData._highlightOverlay)!;
    expect(ghost).toBeDefined(); expect(ghost.visible).toBe(true);
    const next = ghost.getObjectByName('A1')!.matrixWorld.clone();
    w.probe.previewSolution(null); expect(ghost.visible).toBe(false);
    w.probe.previewSolution(-1);
    expect(w.createGhost).toHaveBeenCalledTimes(1);
    expect(w.scene.children.find(n => n.userData._highlightOverlay)).toBe(ghost);
    expect(ghost.getObjectByName('A1')!.matrixWorld.equals(next)).toBe(false);
    expect(w.probe._activeSolutionIdx).toBe(0);
    w.plugin.onModelCleared(); expect(ghost.parent).toBeNull();
  });

  it('creates no preview before the robot tools feature supplies its factory', () => {
    const w = setup(), before = driveState(w.drives);
    robotTools.current = undefined;
    w.probe.previewSolution(1);
    expect(w.createGhost).not.toHaveBeenCalled();
    expect(w.scene.children.some(n => n.userData._highlightOverlay)).toBe(false);
    expect(driveState(w.drives)).toEqual(before);
  });

  it('the point-window chevrons show the next / previous ghost only while hovered', () => {
    const w = setup(), before = driveState(w.drives);
    ikEditStore.setActive({ path: 'Point', name: 'Point', reachable: true, solutionCount: 3, solutionIndex: 0,
      poseMm: [0, 0, 0], poseDeg: [0, 0, 0], interpolation: 'PointToPoint', speedToTarget: .5,
      linearSpeed: 100, linearAccel: 100, enableBlending: false, blendRadius: 0, waitForSeconds: 0, pickAndPlace: false }, w.probe.controller);
    render(createElement(popoverContentRegistry.get('ik-target')!));
    const next = screen.getByRole('button', { name: 'Next IK configuration' });
    fireEvent.pointerEnter(next);
    const ghost = w.scene.children.find(n => n.userData._highlightOverlay)!;
    expect(ghost.visible).toBe(true);
    const nextPose = ghost.getObjectByName('A1')!.matrixWorld.clone();
    fireEvent.pointerLeave(next); expect(ghost.visible).toBe(false);
    const previous = screen.getByRole('button', { name: 'Previous IK configuration' });
    fireEvent.pointerEnter(previous); expect(ghost.visible).toBe(true);
    expect(ghost.getObjectByName('A1')!.matrixWorld.equals(nextPose)).toBe(false);
    fireEvent.pointerLeave(previous); expect(ghost.visible).toBe(false);
    expect(driveState(w.drives)).toEqual(before); expect(w.probe._activeSolutionIdx).toBe(0);
  });

  it('removes a cached preview when the RobotIK component is removed but its node remains', () => {
    const w = setup(); w.probe.previewSolution(1);
    const ghost = w.scene.children.find(n => n.userData._highlightOverlay)!;
    w.probe.viewer.registry = new NodeRegistry();
    w.probe.onSelection(EMPTY_SNAPSHOT);
    expect(ghost.parent).toBeNull(); expect(ghost.children).toHaveLength(0);
    expect(w.root.parent).toBe(w.scene);
  });
});
