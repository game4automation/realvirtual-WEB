// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-path-point-ghost-session.ts — ONE flow for the points of every path (plan-2585 F12): IKPath
 * points (serial robots) and MechanismPath points (Delta). A point kind plugs in as an adapter:
 *
 * - `isBusy(point)`: the robot / mechanism may not be set really (its path runs, another authority holds it);
 * - `solve(point, worldPosition)`: the hypothetical solution as a `GhostPoseSource`, or null = unreachable;
 * - `commit(point, worldPosition)`: the point kind's command (IK: the point edit; Delta:
 *   `mechanism.targetSetPose`), one history step, effective from the next approach;
 * - `moveFree(point)`: the ordinary behaviour when not busy (IK: the robot jumps; Delta: move to target).
 *
 * Flow: select -> free (ordinary behaviour, no ghost) | busy (the ghost at the point, the real mechanism
 * untouched) -> preview (only the ghost moves) -> commit (once) | run ends -> the drag is aborted, the ghost
 * hidden and the point handed back. The ghost is the one `RVPoseGhost` of the scene (same look for both).
 *
 * On demand: installed on the RobotTools slot `robotTools.pointGhost` by every feature that needs it
 * (robot tools, mechanism planner), idempotent; adapters register through the session and unregister
 * with the function it returns (plugins 4, tier-boundary 5: core runs without the Private adapter).
 */

import { Vector3 } from 'three';
import type { Object3D } from 'three';
import { RVPoseGhost } from './rv-pose-ghost';
import { robotTools } from './rv-robot-tools-port';
import type { PointGhostSlot } from './rv-robot-tools-types';

export interface PointGhostAdapter {
  readonly kind: string;
  owns(point: Object3D): boolean;
  isBusy(point: Object3D): boolean;
  solve?(point: Object3D, worldPosition: Vector3): import('./rv-pose-ghost').GhostPoseSource | null;
  /** Existing FK renderers retain their tool/rail handling and own their reusable ghost. */
  presentation?: {
    readonly ghost: RVPoseGhost | undefined;
    show(worldPosition: Vector3): boolean;
  };
  commit(point: Object3D, worldPosition: Vector3): Promise<boolean>;
  moveFree(point: Object3D): void;
}

export type PointGhostSelection = 'none' | 'free' | 'busy';

export class PathPointGhostSession {
  private readonly adapters = new Set<PointGhostAdapter>();
  private adapter: PointGhostAdapter | null = null;
  private point: Object3D | null = null;
  private readonly at = new Vector3();

  constructor(private readonly scene: Object3D, private readonly poseGhost: RVPoseGhost = new RVPoseGhost(scene)) {}

  get ghost(): RVPoseGhost { return this.adapter?.presentation?.ghost ?? this.poseGhost; }

  register(adapter: PointGhostAdapter): () => void {
    this.adapters.add(adapter);
    return () => {
      this.adapters.delete(adapter);
      if (this.adapter === adapter || this.adapters.size === 0) this.release();
    };
  }

  /** A point was selected. Free -> the adapter's ordinary behaviour; busy -> the ghost at the point. */
  select(point: Object3D | null): PointGhostSelection {
    this.release();
    if (!point) return 'none';
    let adapter: PointGhostAdapter | null = null;
    for (const a of this.adapters) if (a.owns(point)) { adapter = a; break; }
    if (!adapter) return 'none';
    if (!adapter.isBusy(point)) { adapter.moveFree(point); return 'free'; }
    this.adapter = adapter; this.point = point;
    point.updateWorldMatrix(true, false);
    this.show(this.at.setFromMatrixPosition(point.matrixWorld));
    return 'busy';
  }

  /** While dragging the gizmo on the ghost: only the ghost follows (re-solve). */
  preview(worldPosition: Vector3): boolean {
    if (!this.adapter || !this.point) return false;
    return this.show(worldPosition);
  }

  /** The gesture ends: the point kind's command, once. False when the run ended meanwhile. */
  async commit(worldPosition: Vector3): Promise<boolean> {
    const adapter = this.adapter, point = this.point;
    if (!adapter || !point || !adapter.isBusy(point)) { this.release(); return false; }
    return adapter.commit(point, worldPosition.clone());
  }

  /** Per frame: follow the ghost; hand the point back when the run ended. */
  frame(): 'idle' | 'busy' | 'handed-over' {
    if (!this.adapter || !this.point) return 'idle';
    if (!this.adapter.isBusy(this.point)) { this.release(); return 'handed-over'; }
    this.ghost.update();
    return 'busy';
  }

  /** Drop the selection, optionally only for its owner; editor presentations stay reusable. */
  release(owner?: PointGhostAdapter): void {
    if (owner && this.adapter !== owner) return;
    // The IK editor retains its preview until model clear/dispose. Detaching it here
    // loses the hidden overlay on Stop and needlessly rebuilds it on selection.
    if (this.adapter?.presentation) this.adapter.presentation.ghost?.hide();
    else this.poseGhost.clear();
    this.adapter = null; this.point = null;
  }

  dispose(): void { this.release(); this.adapters.clear(); this.poseGhost.dispose(); }

  private show(worldPosition: Vector3): boolean {
    if (this.adapter!.presentation) return this.adapter!.presentation.show(worldPosition);
    const source = this.adapter!.solve?.(this.point!, worldPosition);
    if (source) return this.ghost.showPoses(source, 'reachable');
    // Unreachable: keep the last solution in the replay look (as the robot ghost does).
    if (this.ghost.state !== 'hidden') { (this.ghost as unknown as { present(s: string): void }).present('replay'); return false; }
    return false;
  }
}

const sessions = new WeakMap<Object3D, PathPointGhostSession>();
const slot: PointGhostSlot = {
  session: scene => {
    let s = sessions.get(scene);
    if (!s) { s = new PathPointGhostSession(scene); sessions.set(scene, s); }
    return s;
  },
  dispose: scene => { sessions.get(scene)?.dispose(); sessions.delete(scene); },
};

/** Install the slot `robotTools.pointGhost` (idempotent, stateless across viewers: one session per scene). */
export function installPointGhostSlot(): PointGhostSlot {
  return robotTools.pointGhost ??= slot;
}
