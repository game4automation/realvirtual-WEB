// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-robot-point-triads.ts — the IKPath adapter over the one path drawing block
 * (`rv-path-visual.ts`, plan-2585); before that the triad drawing of plan-2562 Phase 3.
 *
 * Supplied with RobotTools by the on-demand RobotIK feature (component:RobotIK, which
 * the model load awaits before the bake), so the eager path visualizer carries only
 * the calls and the drawing block stays out of the startup graph.
 *
 * Per path ONE `PathVisual`, keyed by the visualizer's path visual. The visualizer's
 * sphere handles become numbered bubbles and stay the pick handles in
 * `drawnRobotPoints`. PathVisual colours them using the visualizer's reach cache.
 *
 * - Gate `robot.pointTriad` alone (no `path`): triads only, the visualizer keeps its
 *   polyline; the selected point gets the path's ring.
 * - Gate `path.visual` (with `path`): the block also draws the polyline; while the path
 *   runs the ring belongs to its next target (`CurrentTarget`) and a selected point keeps
 *   only its dot (one ring per path, never two); a running coupled path is drawn at
 *   `displayFrame · P` (B9) and its marker entries project that drawn pose (F10).
 *   DrawPath / DrawTargets and the Robot paths category go through rule V.
 *
 * Nothing is stored and no model node moves (component-model 10, bake-picking 8).
 * Everything is released on `remove` (plugins 4).
 */

import { Matrix4 } from 'three';
import type { Object3D, OrthographicCamera, PerspectiveCamera, Vector3 } from 'three';
import type { GizmoHandle } from './rv-gizmo-manager';
import type { OverlayCategory } from '../overlay-visibility-store';
import type { PathPointState, PathReach, PathVisibilityInput, PathVisualSource, RobotPointTriadsPort } from './rv-robot-tools-types';
import type { RVIKPath } from './rv-ik-path';
import { PathVisual } from './rv-path-visual';
import { drawnRobotPoints, robotTools } from './rv-robot-tools-port';
import { inPlacedContent } from '../hmi/rv-ikpath-role-rule';
import type { NodeRegistry } from './rv-node-registry';

/** What the adapter reads for rule V (gate `path.visual`): document, selection, sample state. */
export interface RobotPointTriadsHost {
  registry(): NodeRegistry | null;
  selected(): Object3D | null;
  sampleInactive(path: RVIKPath): boolean;
}

/** Centre dot on screen; the 44 px pick radius of the markers is unchanged. */
export const ROBOT_POINT_DOT_PX = 10;

/** One drawn IK path: the data source of its PathVisual. */
class IkPathSource implements PathVisualSource {
  readonly count: number;
  selected: Object3D | null = null;
  private readonly display = new Matrix4();
  private coupled = false;

  constructor(readonly nodes: readonly Object3D[], readonly path: RVIKPath | undefined, private readonly host?: RobotPointTriadsHost,
    private readonly reaches?: readonly PathReach[]) {
    this.count = nodes.length;
  }

  /** Called once per sync before the frames are read: the moving frame of a running coupled path. */
  private refreshDisplay(): void {
    const port = this.path ? robotTools.current?.coupled : undefined;
    this.coupled = !!port?.displayFrame(this.path!, this.display);
  }

  frame(i: number, out: Matrix4): boolean {
    if (i === 0) this.refreshDisplay();
    const world = this.nodes[i].matrixWorld;
    if (this.coupled) out.multiplyMatrices(this.display, world); else out.copy(world);
    return true;
  }

  interp(i: number): string {
    return this.path?.targets[i]?.InterpolationToTarget ?? 'PointToPoint';
  }

  reach(i: number): PathReach {
    return this.reaches?.[i] ?? 'unknown';
  }

  state(i: number): PathPointState {
    const path = this.path;
    if (path?.PathIsActive) return path.CurrentTarget && path.CurrentTarget.node === this.nodes[i] ? 'next' : 'normal';
    return this.selected === this.nodes[i] ? 'selected' : 'normal';
  }

  visibility(out: PathVisibilityInput): PathVisibilityInput {
    const path = this.path, host = this.host;
    if (!path) return out;
    out.drawPath = path.DrawPath; out.drawTargets = path.DrawTargets; out.running = path.PathIsActive;
    const registry = host?.registry();
    if (!host || !registry) return out;
    // Rule V inputs (F6, F7 / LOP #661): placed content only while robot, path or a point is selected; an inactive sample never.
    out.sampleInactive = host.sampleInactive(path);
    out.inPlacedContent = inPlacedContent(registry, path.node);
    out.selectedTouches = out.inPlacedContent && this.touches(host.selected());
    return out;
  }

  /** The selection is the robot (or a part of it, or the placement holding it), the path or one of its points. */
  private touches(selected: Object3D | null): boolean {
    if (!selected) return false;
    const robot = this.path?.robot?.node ?? null;
    if (selected === this.path!.node || this.nodes.includes(selected)) return true;
    if (!robot) return false;
    for (let n: Object3D | null = selected; n; n = n.parent) if (n === robot) return true; // part of the robot
    for (let n: Object3D | null = robot; n; n = n.parent) if (n === selected) return true; // robot inside the selection
    return false;
  }
}

interface PathEntry { source: IkPathSource; visual: PathVisual }

export class RobotPointTriads implements RobotPointTriadsPort {
  private editSelected: Object3D | null = null;
  private readonly paths = new Map<object, PathEntry>();
  private readonly pose_ = new Matrix4();

  constructor(private readonly host?: RobotPointTriadsHost) {}

  add(key: object, scene: Object3D, nodes: readonly Object3D[], markers: readonly GizmoHandle[],
    labels: readonly GizmoHandle[], category: OverlayCategory, _visible: boolean, path?: RVIKPath, reaches?: readonly PathReach[]): void {
    this.remove(key);
    const source = new IkPathSource(nodes, path, this.host, reaches);
    const visual = new PathVisual(scene, source, { category, line: !!path, markers, labels, dotPx: ROBOT_POINT_DOT_PX });
    this.paths.set(key, { source, visual });
    if (path) {
      // F10: the marker entries project the drawn pose, not the node.
      markers.forEach((marker, i) => {
        const entry = drawnRobotPoints.get(marker);
        if (entry) entry.at = (out: Vector3) => visual.displayPosition(i, out);
      });
    }
  }

  moved(key: object): boolean {
    return this.paths.get(key)?.visual.sync() ?? false;
  }

  pose(key: object, i: number): Matrix4 | null {
    const entry = this.paths.get(key);
    return entry ? entry.visual.matrixAt(i, this.pose_) : null;
  }

  rail(key: object, i: number): number | undefined {
    const entry = this.paths.get(key), path = entry?.source.path;
    if (!entry || !path) return undefined;
    return robotTools.current?.coupled?.displayRail(path, i, entry.visual.matrixAt(i, this.pose_));
  }

  remove(key: object): void {
    const entry = this.paths.get(key);
    if (!entry) return;
    entry.visual.dispose();
    this.paths.delete(key);
  }

  select(node: Object3D | null): void {
    this.editSelected = node;
    this.applySelection(node);
  }

  private applySelection(node: Object3D | null): void {
    for (const entry of this.paths.values()) {
      const owns = !!node && entry.source.nodes.includes(node);
      const next = owns ? node : null;
      if (entry.source.selected === next) continue;
      entry.source.selected = next;
      entry.visual.sync();
    }
  }

  frame(camera: PerspectiveCamera | OrthographicCamera, width: number, height: number): boolean {
    // The edit gizmo's selection is only one entry point. Read the actual
    // SelectionManager-backed host too, including direct target selection/clear.
    if (this.host) {
      const selected = this.host.selected();
      let pointSelected = false;
      if (selected) for (const entry of this.paths.values()) {
        if (entry.source.nodes.includes(selected)) { pointSelected = true; break; }
      }
      // Direct point selection wins; otherwise keep the edit gizmo's point (9.4).
      // Host-only selection is never stored, so clearing it also clears C3 styling.
      this.applySelection(pointSelected ? selected : this.editSelected);
    }
    let changed = false;
    for (const entry of this.paths.values()) if (entry.visual.frame(camera, width, height)) changed = true;
    return changed;
  }
}
