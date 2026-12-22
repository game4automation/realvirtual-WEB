// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-pose-ghost.ts — the ONE ghost (plan-2585 F11, Thomas 2026-12-02): a read-only clone overlay of
 * a set of rigid bodies, drawn at hypothetical poses. Taken out of `RVRobotGhost` (plan-2552), which
 * is now this class plus serial FK; the mechanism ghost (Private `MechanismGhostSource`) feeds the
 * same class through a `GhostPoseSource`. Both therefore share look and behaviour:
 *
 * - clones share the source geometry (never disposed here) with one translucent material, a
 *   view-space rim and depth test (the robot ghost's look, `rv-robot-ghost-style.ts`);
 * - the main pass on `NO_AO_LAYER` (the plugins 8 exception: a second body needs scene depth),
 *   `_highlightOverlay` (never picked, baked or exported), no component or identity data on a
 *   clone (node-identity 6, bake-picking 13/18), baked chunks drawn through `GhostChunkOverlay`;
 * - states `reachable` / `replay` / `hidden`; at most ONE visible ghost per scene.
 *
 * On demand only (robot tools and mechanism planner features).
 */

import { Group, Matrix4, Mesh, MeshBasicMaterial } from 'three';
import type { BufferGeometry, Object3D } from 'three';
import { NO_AO_LAYER } from './rv-constants';
import type { NodeRegistry } from './rv-node-registry';
import type { BakeRegistry } from './rv-bake-registry';
import { chunkMetaOf } from './rv-bake-chunk';
import { GhostChunkOverlay } from './rv-robot-ghost-geometry';
import { refreshWorldMatrix } from './rv-world-matrix';
import { ROBOT_GHOST_REACHABLE_COLOR, ROBOT_GHOST_REPLAY_COLOR, ROBOT_GHOST_OPACITY, ROBOT_GHOST_RIM_STRENGTH } from './rv-robot-ghost-style';

export type RobotGhostState = 'reachable' | 'replay' | 'hidden';

/** What a ghost draws: rigid bodies (each cloned with its subtree up to the next body) and their poses. */
export interface GhostPoseSource {
  /** The source bodies; a body's children that are themselves bodies are cloned as their own body. */
  links(): readonly Object3D[];
  /** World pose of body `i` in the hypothetical solution; false = not drawn now. */
  pose(i: number, out: Matrix4): boolean;
  /** Changes when the set of bodies (structure) changes; the clones are rebuilt then. */
  revision(): number;
}

interface PoseBody { group: Group }

export class RVPoseGhost {
  /** Every ghost (robot points, Jog configurations, mechanism points) shares one visible overlay per scene. */
  protected static readonly visibleByScene = new WeakMap<Object3D, RVPoseGhost>();
  private static readonly priorityByScene = new WeakMap<Object3D, { owner: RVPoseGhost; previous?: RVPoseGhost }>();
  readonly root = new Group();
  protected material: MeshBasicMaterial | null = null;
  protected readonly chunks: GhostChunkOverlay[] = [];
  protected bakeRevision = -1;
  protected currentState: RobotGhostState = 'hidden';
  protected isDisposed = false;
  private readonly geometries = new Set<BufferGeometry>();
  protected readonly disposedGeometries = new WeakSet<BufferGeometry>();
  private readonly onGeometryDispose = (event: { target: BufferGeometry }): void => {
    this.disposedGeometries.add(event.target);
    event.target.removeEventListener('dispose', this.onGeometryDispose);
    this.geometries.delete(event.target);
    // A bake can dispose several source geometries in succession. Continue
    // observing them until the next build/dispose, even after dropping clones.
    this.hide(); this.releaseClones(true);
  };
  private source: GhostPoseSource | null = null;
  private sourceRevision = -1;
  private readonly bodies: PoseBody[] = [];
  private readonly cloneVisibility: { source: Object3D; clone: Object3D }[] = [];
  private readonly poseScratch = new Matrix4();
  private readonly sceneInverse = new Matrix4();

  constructor(protected readonly scene: Object3D,
    protected readonly bake?: Pick<BakeRegistry, 'revision'> & Partial<Pick<BakeRegistry, 'instanceOfMesh'>>,
    protected readonly registry?: NodeRegistry) {
    this.root.name = '__rvPoseGhost';
    this.markOverlay(this.root);
    this.root.matrixAutoUpdate = false;
    this.root.visible = false;
  }

  get state(): RobotGhostState { return this.currentState; }
  get disposed(): boolean { return this.isDisposed; }

  /** Temporarily own the visible slot without ending the previous session. In particular,
   * Jog must keep its preview index while its overlay is covered. Hidden/disposed sessions
   * are never resurrected. A later presentation intent becomes the restoration candidate. */
  takePriority(): () => void {
    const lease = { owner: this, previous: RVPoseGhost.visibleByScene.get(this.scene) };
    RVPoseGhost.priorityByScene.set(this.scene, lease);
    if (lease.previous && lease.previous !== this) lease.previous.root.visible = false;
    return () => {
      if (RVPoseGhost.priorityByScene.get(this.scene) !== lease) return;
      RVPoseGhost.priorityByScene.delete(this.scene);
      const previous = lease.previous;
      if (previous && !previous.disposed && previous.state !== 'hidden') {
        previous.present(previous.state); previous.update();
      }
    };
  }

  /** Show `source` at its poses. Returns false when nothing can be shown (disposed, hidden, no body). */
  showPoses(source: GhostPoseSource, state: RobotGhostState = 'reachable'): boolean {
    this.hide();
    if (this.isDisposed || state === 'hidden') return false;
    const revision = source.revision(), bake = this.bake?.revision ?? 0;
    if (this.source !== source || this.sourceRevision !== revision || this.bakeRevision !== bake) {
      this.releaseClones();
      this.source = source; this.sourceRevision = revision; this.bakeRevision = bake;
      this.buildBodies(source);
    }
    if (!this.bodies.length) return false;
    this.present(state);
    this.update();
    return !this.isDisposed;
  }

  /** Re-read the source poses (and chunk visibility); allocation-free. */
  update(): void {
    const source = this.source;
    if (!source || this.isDisposed || !this.root.visible) return;
    refreshWorldMatrix(this.scene);
    this.sceneInverse.copy(this.scene.matrixWorld).invert();
    for (let i = 0; i < this.bodies.length; i++) {
      const group = this.bodies[i].group;
      group.visible = source.pose(i, this.poseScratch);
      if (group.visible) group.matrix.multiplyMatrices(this.sceneInverse, this.poseScratch);
    }
    for (const chunk of this.chunks) chunk.update();
    for (const entry of this.cloneVisibility) {
      let visible = true;
      for (let node: Object3D | null = entry.source; node; node = node.parent) {
        if (!node.visible) { visible = false; break; }
      }
      entry.clone.visible = visible;
    }
    this.root.updateMatrixWorld(true);
  }

  hide(): void {
    this.root.visible = false; this.currentState = 'hidden';
    if (RVPoseGhost.visibleByScene.get(this.scene) === this) RVPoseGhost.visibleByScene.delete(this.scene);
  }

  /** Release a session's source and overlay while keeping this ghost reusable. */
  clear(): void {
    this.hide(); this.root.removeFromParent(); this.releaseClones();
    this.source = null; this.sourceRevision = -1; this.bakeRevision = -1;
  }

  dispose(): void {
    if (this.isDisposed) return;
    this.clear();
    this.onDispose();
    this.isDisposed = true;
  }

  /** Subclass hook: drop its own references on dispose. */
  protected onDispose(): void { /* nothing in the base */ }

  /** Colour the ghost for `state`, take the scene's one visible slot and attach the root. */
  protected present(state: RobotGhostState): void {
    this.material?.color.setHex(state === 'reachable' ? ROBOT_GHOST_REACHABLE_COLOR : ROBOT_GHOST_REPLAY_COLOR);
    const priority = RVPoseGhost.priorityByScene.get(this.scene);
    if (priority && priority.owner !== this) {
      priority.previous = this;
      this.currentState = state; this.root.visible = false;
      return;
    }
    const previous = RVPoseGhost.visibleByScene.get(this.scene);
    if (previous && previous !== this) {
      if (priority) previous.root.visible = false;
      else previous.hide();
    }
    RVPoseGhost.visibleByScene.set(this.scene, this);
    this.currentState = state; this.root.visible = true;
    if (!this.root.parent) this.scene.add(this.root);
  }

  /** The one ghost material (robot ghost look). Exposed for the parity test. */
  protected createGhostMaterial(): MeshBasicMaterial {
    const material = new MeshBasicMaterial({ color: ROBOT_GHOST_REACHABLE_COLOR,
      transparent: true, opacity: ROBOT_GHOST_OPACITY, depthTest: true, depthWrite: false });
    // View-space Fresnel in the existing pass: shared CAD geometry stays untouched,
    // with no edge meshes, extra draw calls or resources to release. Multiplying
    // the current colour keeps reachable cyan and replay grey distinct.
    material.onBeforeCompile = shader => {
      shader.uniforms.robotGhostRimStrength = { value: ROBOT_GHOST_RIM_STRENGTH };
      const varyings = 'varying vec3 vGhostNormal;\nvarying vec3 vGhostView;\n';
      shader.vertexShader = varyings + shader.vertexShader.replace('#include <project_vertex>', `
        #include <project_vertex>
        vGhostNormal = normalMatrix * normal;
        vGhostView = -mvPosition.xyz;
      `);
      shader.fragmentShader = 'uniform float robotGhostRimStrength;\n' + varyings
        + shader.fragmentShader.replace('#include <opaque_fragment>', `
          float ghostFacing = abs(dot(normalize(vGhostNormal),
            isOrthographic ? vec3(0.0, 0.0, 1.0) : normalize(vGhostView)));
          float ghostRim = robotGhostRimStrength * pow(1.0 - clamp(ghostFacing, 0.0, 1.0), 2.0);
          diffuseColor.a = min(1.0, diffuseColor.a + ghostRim);
          outgoingLight *= 1.0 + ghostRim;
          #include <opaque_fragment>
        `);
    };
    material.customProgramCacheKey = () => 'rv-robot-ghost-rim-v1';
    return material;
  }

  protected markOverlay(node: Object3D): void {
    node.userData = { _highlightOverlay: true };
    // Keep scene depth (J1a review / plugins 8) without entering AO's gbuffer.
    // The flag, independently of this layer, excludes picking, bake and export.
    node.layers.set(NO_AO_LAYER);
    node.renderOrder = 9996;
    node.raycast = () => {};
  }

  protected skip(source: Object3D): boolean {
    const mesh = source as Mesh & { isInstancedMesh?: boolean; isSkinnedMesh?: boolean; isBatchedMesh?: boolean };
    return !!(source.userData._highlightOverlay || source.renderOrder >= 9000
      || mesh.isInstancedMesh || mesh.isSkinnedMesh || mesh.isBatchedMesh
      || (mesh.isMesh && this.disposedGeometries.has(mesh.geometry)));
  }

  /** ONE clone of `source` (no children) under `parent`: shared geometry, the ghost material, overlay marks. */
  protected cloneNode(source: Object3D, parent: Object3D): Object3D {
    if (!this.material) this.material = this.createGhostMaterial();
    const mesh = source as Mesh;
    const chunk = mesh.isMesh && chunkMetaOf.has(mesh.geometry);
    const node = mesh.isMesh && !chunk ? new Mesh(mesh.geometry, this.material) : new Group();
    if (mesh.isMesh && !this.geometries.has(mesh.geometry)) {
      this.geometries.add(mesh.geometry);
      mesh.geometry.addEventListener('dispose', this.onGeometryDispose);
    }
    this.markOverlay(node); node.name = source.name; node.visible = source.visible;
    node.matrixAutoUpdate = false;
    parent.add(node);
    if (chunk) this.chunks.push(new GhostChunkOverlay(mesh, node, this.material, n => this.markOverlay(n), this.bake));
    return node;
  }

  protected releaseClones(keepGeometryListeners = false): void {
    if (!keepGeometryListeners) {
      for (const geometry of this.geometries) geometry.removeEventListener('dispose', this.onGeometryDispose);
      this.geometries.clear();
    }
    for (const chunk of this.chunks) chunk.dispose();
    this.chunks.length = 0;
    this.root.clear(); this.bodies.length = 0;
    this.cloneVisibility.length = 0;
    this.material?.dispose(); this.material = null;
    // Geometry belongs to the model / BakedAsset; never dispose it here.
    this.onClonesReleased();
    if (keepGeometryListeners) { this.source = null; this.sourceRevision = -1; }
  }

  /** Subclass hook: its own clone bookkeeping goes with the clones. */
  protected onClonesReleased(): void { /* nothing in the base */ }

  /** One group per body at the body's pose; each body's subtree up to the next body at its authored offset. */
  private buildBodies(source: GhostPoseSource): void {
    const links = source.links(), set = new Set(links);
    for (const body of links) {
      const group = new Group(); this.markOverlay(group); group.matrixAutoUpdate = false; group.name = body.name;
      this.root.add(group); this.bodies.push({ group });
      refreshWorldMatrix(body);
      const bodyInverse = body.matrixWorld.clone().invert();
      const visit = (node: Object3D): void => {
        if (node !== body && set.has(node)) return;
        if (this.skip(node)) return;
        refreshWorldMatrix(node);
        const clone = this.cloneNode(node, group);
        this.cloneVisibility.push({ source: node, clone });
        clone.matrix.multiplyMatrices(bodyInverse, node.matrixWorld);
        for (const child of node.children) visit(child);
      };
      visit(body);
    }
  }
}
