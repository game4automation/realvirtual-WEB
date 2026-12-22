// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Matrix3, Matrix4, Quaternion, Vector3 } from 'three';
import type { BufferGeometry, Mesh, Object3D } from 'three';
import type { RVRobotIK } from './rv-robot-ik';
import type { JointChainParams } from './rv-ik-solver';
import { chainFk, createChainFkResult } from './rv-robot-fk';
import { externalAxisOf } from './rv-external-axis-link';
import { refreshWorldMatrix } from './rv-world-matrix';
import { effectivelyVisible } from './rv-pick-backend';
import { robotToolState } from './rv-robot-tool-tcp-port';
import { readToolWorldMatrix, robotToolChangeState, toolTransformOf } from './rv-robot-tool-change-port';
import { robotFlangeNode } from './rv-robot-flange';
import { RVPoseGhost, type RobotGhostState } from './rv-pose-ghost';
export { ROBOT_GHOST_REACHABLE_COLOR, ROBOT_GHOST_REPLAY_COLOR, ROBOT_GHOST_OPACITY, ROBOT_GHOST_RIM_STRENGTH } from './rv-robot-ghost-style';
export type { RobotGhostState } from './rv-pose-ghost';

interface GhostLink {
  source: Object3D;
  node: Object3D;
  parent: GhostLink | null;
  /** Retained robot-local world matrix, including static intermediate nodes. */
  world: Matrix4;
  axis: number;
  scale: Vector3;
  geometry: BufferGeometry | null;
}

/** Whole-arm, read-only FK overlay. The owning lazy feature calls update() each
 * render and disposes it on model clear / component removal. No component data,
 * identity, pick data or chunk metadata is copied into the overlay (identity 6).
 *
 * plan-2585: the ONE ghost (`RVPoseGhost`, rv-pose-ghost.ts) supplies cloning, material, overlay
 * marks, chunk overlays, states and the one-visible-ghost-per-scene rule; this class adds only the
 * serial-chain FK, the coupled tool and the rail. Public API and behaviour are those of plan-2552.
 */
export class RVRobotGhost extends RVPoseGhost {
  private robot: RVRobotIK | null = null;
  private chain: JointChainParams | null = null;
  private readonly links: GhostLink[] = [];
  private tool: Object3D | null = null;
  private toolLink: GhostLink | null = null;
  private readonly angles: number[] = [];
  private fk = createChainFkResult(0);
  private rail: number | undefined;
  private readonly matrix = new Matrix4();
  private readonly baseInverse = new Matrix4();
  private readonly pose = new Matrix4();
  private readonly position = new Vector3();
  private readonly quaternion = new Quaternion();
  private readonly scale = new Vector3();
  private readonly railDelta = new Vector3();
  private readonly railLinear = new Matrix3();

  constructor(scene: Object3D,
    bake?: ConstructorParameters<typeof RVPoseGhost>[1],
    registry?: ConstructorParameters<typeof RVPoseGhost>[2]) {
    super(scene, bake, registry);
    this.root.name = '__rvRobotGhost';
  }

  /** Angles are drive command values (degrees, or mm for a prismatic joint).
   * rail is an optional hypothetical external-axis position in physical mm.
   * Returns false when a physical chain cannot supply an honest preview.
   */
  show(robot: RVRobotIK, angles: readonly number[], rail: number | undefined = undefined,
    state: RobotGhostState = 'reachable'): boolean {
    this.hide();
    if (this.isDisposed || state === 'hidden') return false;
    const chain = robot.getJointChain(), drives = robot.getAxisDrives();
    if (!chain || angles.length !== drives.length || !angles.every(Number.isFinite)
      || (rail !== undefined && (!Number.isFinite(rail) || !externalAxisOf(robot)))) return false;
    // One instance belongs to one robot. Rig changes rebuild on show; update()
    // also calls show on a tool change so a visible ghost never keeps a stale tool.
    if (this.robot && this.robot !== robot) return false;
    const tool = this.externalTool(robot);
    const revision = this.bake?.revision ?? 0;
    if (this.chain !== chain || this.bakeRevision !== revision || this.tool !== tool || this.structureChanged(robot.node)) {
      this.releaseClones();
      this.robot = robot; this.chain = chain;
      this.tool = tool;
      this.bakeRevision = revision;
      this.fk = createChainFkResult(drives.length);
      this.build(robot);
    }
    this.angles.length = angles.length;
    for (let i = 0; i < angles.length; i++) this.angles[i] = angles[i];
    if (this.toolLink) this.updateToolLocal(this.toolLink, true);
    chainFk(chain, angles, this.fk);
    for (let i = 0; i < this.links.length; i++) {
      const link = this.links[i];
      if (link.axis >= 0) {
        const frame = this.fk.frames[link.axis];
        this.pose.compose(this.position.fromArray(frame.pos), this.quaternion.fromArray(frame.quat), link.scale);
        if (link.parent) link.node.matrix.copy(link.parent.world).invert().multiply(this.pose);
        else link.node.matrix.copy(this.pose);
      }
      if (link.parent) link.world.multiplyMatrices(link.parent.world, link.node.matrix);
      else link.world.copy(link.node.matrix);
    }
    this.rail = rail;
    this.present(state);
    this.update();
    return !this.isDisposed;
  }

  /** Follow the live base/carrier, tool coupling and source visibility. Scratch
   * is retained; newly needed visible runs grow the overlay pool. A tool change
   * rebuilds once via show(), including FK and clone/material allocation.
   */
  override update(): void {
    const robot = this.robot;
    if (!robot || this.isDisposed) return;
    let ancestor: Object3D | null = robot.node;
    while (ancestor && ancestor !== this.scene) ancestor = ancestor.parent;
    if (!ancestor) { this.dispose(); return; }
    if (!this.root.visible) return;
    if (this.tool !== this.externalTool(robot)) {
      this.show(robot, this.angles, this.rail, this.currentState); return;
    }
    // A runtime coupled tool follows a logical flange relation even while its
    // physical parent remains the storage socket. Never move the real tool.
    if (this.toolLink) this.updateToolLocal(this.toolLink);
    for (const link of this.links) link.node.visible = link.parent ? link.source.visible : effectivelyVisible(link.source);
    if (this.toolLink) this.toolLink.node.visible = effectivelyVisible(this.toolLink.source);
    for (const chunk of this.chunks) chunk.update();
    refreshWorldMatrix(robot.node);
    this.matrix.copy(robot.node.matrixWorld);
    if (this.rail !== undefined) {
      const link = externalAxisOf(robot);
      if (!link) { this.hide(); return; }
      const drive = link.drive;
      if (drive.node.parent) refreshWorldMatrix(drive.node.parent);
      drive.getAxis(this.railDelta);
      drive.getHomeLocalQuaternion(this.quaternion);
      this.railDelta.applyQuaternion(this.quaternion).multiplyScalar(drive.positionToLocalOffset(this.rail - drive.currentPosition));
      if (drive.node.parent) this.railDelta.applyMatrix3(this.railLinear.setFromMatrix4(drive.node.parent.matrixWorld));
      this.matrix.elements[12] += this.railDelta.x;
      this.matrix.elements[13] += this.railDelta.y;
      this.matrix.elements[14] += this.railDelta.z;
    }
    refreshWorldMatrix(this.scene);
    this.root.matrix.copy(this.scene.matrixWorld).invert().multiply(this.matrix);
    this.root.updateMatrixWorld(true);
  }

  protected override onDispose(): void {
    this.robot = null; this.chain = null; this.tool = null; this.angles.length = 0;
  }

  protected override onClonesReleased(): void {
    this.links.length = 0; this.toolLink = null;
  }

  /** No general subtree revision exists on RobotIK. Compare source/parent and
   * geometry identities on show; arm motion changes none of these identities.
   */
  private structureChanged(root: Object3D): boolean {
    let index = 0, changed = false;
    const visit = (source: Object3D, parent: Object3D | null): void => {
      if (changed || this.skip(source)) return;
      const link = this.links[index++];
      if (!link || link.source !== source || (link.parent?.source ?? null) !== parent
        || ((source as Mesh).isMesh && (source as Mesh).geometry !== link.geometry)) {
        changed = true; return;
      }
      for (const child of source.children) visit(child, source);
    };
    visit(root, null);
    if (this.toolLink) visit(this.toolLink.source, this.toolLink.parent!.source);
    return changed || index !== this.links.length;
  }

  private externalTool(robot: RVRobotIK): Object3D | null {
    const runtime = robotToolChangeState(robot);
    const tool = runtime?.flangeState === 'empty' ? null : runtime?.coupledTool
      ?? (this.registry ? robotToolState(robot.node, this.registry).tool : null);
    for (let node = tool; node; node = node.parent) if (node === robot.node) return null;
    return tool;
  }

  private updateToolLocal(link: GhostLink, capture = false): void {
    const transform = toolTransformOf(link.source);
    if (transform?.parent === link.parent!.source) link.node.matrix.copy(transform.local);
    else if (capture) {
      readToolWorldMatrix(link.parent!.source, this.pose);
      link.node.matrix.copy(this.pose).invert().multiply(readToolWorldMatrix(link.source, this.pose));
    }
  }

  private build(robot: RVRobotIK): void {
    refreshWorldMatrix(robot.node);
    this.baseInverse.copy(robot.node.matrixWorld).invert();
    const drives = robot.getAxisDrives();
    const clone = (source: Object3D, parent: GhostLink | null): void => {
      if (this.skip(source)) return;
      refreshWorldMatrix(source);
      const node = this.cloneNode(source, parent?.node ?? this.root);
      if (source === robot.node) node.matrix.identity();
      else node.matrix.copy(source.parent!.matrixWorld).invert().multiply(source.matrixWorld);
      this.matrix.multiplyMatrices(this.baseInverse, source.matrixWorld);
      this.matrix.decompose(this.position, this.quaternion, this.scale);
      const mesh = source as Mesh;
      const link: GhostLink = { source, node, parent, world: new Matrix4(),
        axis: drives.findIndex(d => d.node === source), scale: this.scale.clone(), geometry: mesh.isMesh ? mesh.geometry : null };
      this.links.push(link);
      if (source === this.tool) { this.toolLink = link; this.updateToolLocal(link, true); }
      for (const child of source.children) clone(child, link);
    };
    clone(robot.node, null);
    if (this.tool) {
      const flange = robotFlangeNode(robot) ?? drives.at(-1)?.node;
      const parent = this.links.find(link => link.source === flange);
      if (parent) clone(this.tool, parent);
    }
  }
}
