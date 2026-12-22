// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Point previews and edit presentation, loaded by robot-quick-program through RobotTools. */
import { Matrix4, Vector3 } from 'three';
import type { Object3D } from 'three';
import type { IKEditCandidate } from './rv-external-axis-types';
import type { RobotPointDisplay, RobotMotionRefusal, PointSolve } from './rv-robot-tools-types';
import { MOTION_GROUP_POINT_EDIT_HINT } from './rv-robot-tools-types';
import type { RVRobotIK } from './rv-robot-ik';
import type { RVRobotGhost } from './rv-robot-ghost';
import { ikEditStore, type IKEditActive } from '../hmi/ik-edit-store';
import { externalAxisOf } from './rv-external-axis-link';
import { robotTools } from './rv-robot-tools-port';
import { installPointGhostSlot, type PathPointGhostSession, type PointGhostAdapter } from './rv-path-point-ghost-session';

const busySessions = new WeakMap<RobotBusyPointHost, { session: PathPointGhostSession; off: () => void }>();
/** plan-2585 R3-3: what each host's busy ghost was last solved in (one reused record per host). */
interface GhostFollow { readonly frame: Matrix4; coupled: boolean; reach: boolean }
const ghostFollow = new WeakMap<RobotBusyPointHost, GhostFollow>();
const _frameNow = new Matrix4(), _at = new Vector3();
/** Below these the WorkObject has not moved enough to change the ghost visibly (0.1 mm; ~0.006 deg). */
const FOLLOW_EPS_M = 1e-4, FOLLOW_EPS_ROT = 1e-4;

function noteGhost(host: RobotBusyPointHost, c: IKEditCandidate, reach: boolean): void {
  let s = ghostFollow.get(host);
  if (!s) { s = { frame: new Matrix4(), coupled: false, reach }; ghostFollow.set(host, s); }
  s.coupled = c.kind !== 'adapter' && !!robotTools.current?.coupled?.displayFrame(c.ikPath, s.frame);
  s.reach = reach;
}

/** True when `b` differs from `a` by more than the follow thresholds (no allocation). */
function frameMoved(a: Matrix4, b: Matrix4): boolean {
  const x = a.elements, y = b.elements;
  const dx = x[12] - y[12], dy = x[13] - y[13], dz = x[14] - y[14];
  if (dx * dx + dy * dy + dz * dz > FOLLOW_EPS_M * FOLLOW_EPS_M) return true;
  for (let i = 0; i < 11; i++) if (i !== 3 && i !== 7 && Math.abs(x[i] - y[i]) > FOLLOW_EPS_ROT) return true;
  return false;
}

/**
 * plan-2585 R3-3: the busy ghost follows a moving WorkObject. When the display frame moved more than a
 * small pose delta since the ghost was solved (or coupling started/ended), it is solved again at the
 * drawn pose: one warm solve, no cold multi-branch list (the stepper keeps the authored list), and the
 * edit store is only touched when reach or preview state changed. Never during a gesture or its pending
 * commit (the gizmo's live solve and the commit own the preview) or while a stepper hover ghost is shown.
 * No allocation on this per-frame path.
 */
function followDisplayFrame(host: RobotBusyPointHost, c: IKEditCandidate): void {
  if (host.gizmo?.isDragging || host.gizmo?.pending || host._stepperPreview) return;
  const session = busySessions.get(host)?.session, s = ghostFollow.get(host);
  if (!session || !s) return;
  const coupled = c.kind !== 'adapter' && !!robotTools.current?.coupled?.displayFrame(c.ikPath, _frameNow);
  if (coupled === s.coupled && (!coupled || !frameMoved(s.frame, _frameNow))) return;
  const reachBefore = s.reach, state = host._previewState, reason = host._previewReason;
  const index = host._activeSolutionIdx, count = host._activeSolutions.length;
  const reach = session.preview(_at.setFromMatrixPosition(c.node.matrixWorld));
  if (reach !== reachBefore || state !== host._previewState || reason !== host._previewReason
    || index !== host._activeSolutionIdx || count !== host._activeSolutions.length) host.pushEditState(c, reach);
}

/** Unregister only this editor's adapter; never release another point kind's selection. */
export function clearBusyPoint(host: RobotBusyPointHost): void {
  busySessions.get(host)?.off();
  busySessions.delete(host);
}

/** Internal adapter: selection/solving stay with the editor; J1b display runs lazily. */
export interface RobotBusyPointHost {
  active: IKEditCandidate | null;
  adapterSolve?: PointSolve;
  _busyReason?: RobotMotionRefusal;
  _motionYielded: boolean;
  _holdRealPose: boolean;
  _previewState?: IKEditActive['previewState'];
  _previewReason?: string;
  _displayReplay: boolean;
  _displayUnavailable: boolean;
  _limitRefused: boolean;
  _activeSolutions: number[][];
  _activeSolutionIdx: number;
  /** The point gizmo; a running gesture or pending commit owns the preview (plan-2585 R3-3). */
  readonly gizmo?: { readonly isDragging: boolean; readonly pending: boolean } | null;
  /** A stepper hover ghost is shown; the busy ghost does not follow the display frame meanwhile. */
  _stepperPreview?: boolean;
  refusal(c: IKEditCandidate): string | undefined;
  computePose(c: IKEditCandidate): Pick<IKEditActive, 'poseMm' | 'poseDeg'>;
  clearPreview(): void;
  showBusyPoint(c: IKEditCandidate): boolean;
  pushEditState(c: IKEditCandidate, reach: boolean): void;
  replaySeed(c: IKEditCandidate): readonly number[] | undefined;
  solveDisplay(c: IKEditCandidate, seed?: readonly number[], replayFallback?: boolean | 'unavailable'): number[] | null;
}

function previewReason(host: RobotBusyPointHost): string | undefined {
  return host._busyReason?.kind === 'group'
    ? MOTION_GROUP_POINT_EDIT_HINT + (host._previewReason ? ` ${host._previewReason}` : '')
    : host._previewReason;
}
/** Shared preview/authoring presentation stays out of the startup plugin. */
export function pointEditActive(host: RobotBusyPointHost, c: IKEditCandidate, reachable: boolean, path: string): IKEditActive {
  const previous = ikEditStore.getSnapshot();
  return {
    ...(previous?.path === path ? previous : {}),
    path, name: c.kind === 'adapter' ? c.adapter.label(c.node) : c.node.name || 'Target', blockedReason: host.refusal(c),
    busyKind: host._busyReason?.kind, previewState: host._previewState, previewReason: previewReason(host),
    kind: c.kind, fields: c.kind === 'adapter' ? c.adapter.fields(c) : undefined,
    ...(c.kind === 'adapter' ? { interpolation: '', speedToTarget: 0, linearSpeed: 0, linearAccel: 0, enableBlending: false, blendRadius: 0, waitForSeconds: 0, pickAndPlace: false } : robotTools.current!.values(c.target)), reachable,
    solutionCount: host._activeSolutions.length, solutionIndex: host._activeSolutionIdx,
    ...host.computePose(c),
  };
}

export function pushEditState(host: RobotBusyPointHost, c: IKEditCandidate, reach: boolean): void {
  const tools = robotTools.current;
  if (c !== host.active || !tools) return;
  tools.pushState(reach, host._activeSolutions.length, host._activeSolutionIdx, host.computePose(c));
  if (host._busyReason || host._motionYielded || c.kind === 'adapter') ikEditStore.updateValues({
    previewState: host._previewState, previewReason: previewReason(host),
  });
  if (c.kind === 'adapter') ikEditStore.updateValues({ fields: c.adapter.fields(c) });
}

export function busyPointFrame(host: RobotBusyPointHost, previous: IKEditCandidate | null, blockedReason?: string): void {
  const sessionState = busySessions.get(host)?.session.frame();
  const active = host.active;
  if (!active) return;
  const adapterOwner = active.kind === 'adapter' ? active.adapter.motionOwner(active) : 'free';
  const busyReason = adapterOwner !== 'free' ? { kind: adapterOwner === 'group' ? 'group' as const : 'foreign' as const, reason: 'Robot motion is owned' } : robotTools.current?.motionRefusal(active.robot, host);
  if (!!busyReason !== !!host._busyReason || host._motionYielded) {
    host.clearPreview(); host._busyReason = busyReason; host._motionYielded = false;
    host._previewState = undefined; host._previewReason = undefined;
    if (busyReason) { host._holdRealPose = true; host.pushEditState(active, host.showBusyPoint(active)); }
    ikEditStore.updateValues({ previewState: host._previewState, previewReason: previewReason(host) });
  }
  // PRE/idle already validated the refusal; changing its kind never re-solves.
  host._busyReason = busyReason;
  // A moving WorkObject changes the drawn pose without a busy-state change (plan-2585 R3-3).
  if (sessionState === 'busy' && busyReason && active === previous) followDisplayFrame(host, active);
  const state = ikEditStore.getSnapshot();
  if (active === previous && (state?.blockedReason !== blockedReason || state?.busyKind !== busyReason?.kind)) {
    ikEditStore.updateValues({ blockedReason, busyKind: busyReason?.kind, previewReason: previewReason(host) });
  }
}

export function showBusyPoint(host: RobotBusyPointHost, c: IKEditCandidate, scene: Object3D, ghosts: Map<RVRobotIK, RVRobotGhost>): boolean {
  clearBusyPoint(host);
  const session = installPointGhostSlot().session(scene);
  let reachable = false;
  const adapter: PointGhostAdapter = {
    kind: 'ik',
    owns: point => point === c.node,
    isBusy: () => c.kind === 'adapter' || !!robotTools.current?.motionRefusal(c.robot, host),
    // Authoring and its command remain with the existing IK point gizmo/editor.
    commit: async () => false,
    moveFree: () => {},
    presentation: {
      get ghost() { return ghosts.get(c.robot); },
      show: () => {
        if (c.kind === 'ik-target') c.externalSolved = undefined;
        const angles = host.solveDisplay(c, host.replaySeed(c), 'unavailable');
        const preview = robotTools.current!.busyPointPreview(scene, ghosts, c,
          { angles, railMm: c.kind === 'adapter' ? host.adapterSolve?.railMm : undefined,
            replay: host._displayReplay, unavailable: host._displayUnavailable, limitRefused: host._limitRefused });
        host._previewState = preview.previewState;
        host._previewReason = c.kind === 'adapter' ? host.adapterSolve?.reason ?? preview.previewReason : preview.previewReason;
        reachable = !!angles;
        noteGhost(host, c, reachable);
        return reachable;
      },
    },
  };
  busySessions.set(host, { session, off: session.register(adapter) });
  session.select(c.node);
  return reachable;
}

export function busyPointPreview(scene: Object3D, ghosts: Map<RVRobotIK, RVRobotGhost>, c: IKEditCandidate,
  display: RobotPointDisplay): Pick<IKEditActive, 'previewState' | 'previewReason'> {
  const { angles, replay, unavailable, limitRefused } = display;
  // Both point kinds use this presentation, including clearing a previous reachable ghost.
  ghosts.get(c.robot)?.hide();
  const external = c.kind === 'ik-target' ? c.externalSolved : undefined;
  let previewState: IKEditActive['previewState'] = angles ? (replay ? 'replay' : 'reachable')
    : unavailable ? 'unavailable' : 'unreachable';
  let previewReason = angles ? undefined : external?.refusal
    ?? (unavailable ? 'IK solver unavailable; no valid stored axis positions.'
      : limitRefused ? 'Point is not reachable within the joint limits.' : 'Point is not reachable.');
  if (angles && robotTools.current) {
    let ghost = ghosts.get(c.robot);
    if (!ghost || ghost.disposed) { ghost = robotTools.current.solutionGhost(scene); ghosts.set(c.robot, ghost); }
    const hasRail = !!externalAxisOf(c.robot) || c.robot.externalAxisDeclared();
    const rail = display.railMm ?? (replay ? (hasRail && c.kind === 'ik-target' ? c.target.ExternalAxisPos : undefined) : external?.externalAxisMm);
    if (!ghost.show(c.robot, angles, rail, replay ? 'replay' : 'reachable')) {
      previewState = 'unavailable'; previewReason = 'Robot preview unavailable for this rig.';
    }
  }
  return { previewState, previewReason };
}
