// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import type { RvDocument } from '../ops/rv-document';
import type { IKEditCandidate } from '../engine/rv-external-axis-types';
import { ikEditStore, type IKEditField, type IKEditActive, type PoseField } from './ik-edit-store';
import type { RobotPointGizmo } from '../engine/rv-robot-tools-types';
import type { SelectionSnapshot } from '../engine/rv-selection-manager';
import { getActiveEditTarget } from './rv-edit-target';
import { getSceneStore } from './scene/scene-store-ref';
import { robotTools } from '../engine/rv-robot-tools-port';
import { documentCommandWork } from './rv-bind-queue';
import { commandRegistry } from './rv-command-registry';
import { Euler, Quaternion, Vector3 } from 'three';
import { refreshWorldMatricesDeep } from '../engine/rv-node-transform';
import { nearestAxisAlignedQuaternion, alignClosestAxisTo } from '../engine/rv-pose-align';
import { editorOwnerOf, robotMotionRefusal } from '../engine/rv-robot-point-editor';

/** The eager editor lends lifecycle callbacks; orchestration stays in the robot feature. */
export interface RobotPointEditHost {
  viewer(): RVViewer | null;
  active(c: IKEditCandidate): boolean;
  mayEdit(c: IKEditCandidate): boolean;
  refusal(c: IKEditCandidate): string | undefined;
  pending(value?: boolean): boolean;
  result(c: IKEditCandidate, field: IKEditField, error?: string): void;
  refresh(keepRealPose?: boolean): void;
}

/** Narrow lifecycle adapter supplied by the eager editor to its lazy command session. */
export interface RobotPointEditor {
  readonly viewer: RVViewer | null;
  readonly active: IKEditCandidate | null;
  readonly gizmo: RobotPointGizmo | null;
  _poseEditPending: boolean;
  _holdRealPose: boolean;
  mayEdit(c: IKEditCandidate): boolean;
  refusal(c: IKEditCandidate): string | undefined;
  computePose(c: IKEditCandidate): Pick<IKEditActive, 'poseMm' | 'poseDeg'>;
  refreshStepperSolutions(c: IKEditCandidate): void;
  showBusyPoint(c: IKEditCandidate): boolean;
  pushEditState(c: IKEditCandidate, reachable: boolean): void;
  onSelection(snap: SelectionSnapshot, preserveActive?: boolean, holdRealPose?: boolean): void;
}
export interface RobotPointEditSession extends RobotPointEditHost {
  setPose(c: IKEditCandidate, field: PoseField, value: number): void | Promise<void>;
  alignPose(c: IKEditCandidate, mode: 'down' | 'world'): void | Promise<void>;
  currentDocument(): object | undefined;
  observeDocument(): void;
  dispose(): void;
}

/** Command feedback and document observation load with the robot tools feature. */
export function createPointEditSession(editor: RobotPointEditor): RobotPointEditSession {
  let document: RvDocument | undefined;
  let offDocument: (() => void) | undefined;
  let offCommand: (() => void) | undefined;
  const refreshAuthoredPoint = (): void => {
    const c = editor.active, tools = robotTools.current;
    if (!c || !tools || session.pending()) return;
    if (c.kind === 'adapter') { editor.onSelection(editor.viewer!.selectionManager.getSnapshot(), true); return; }
    editor.refreshStepperSolutions(c);
    if (tools.motionRefusal(c.robot, editor)) editor.pushEditState(c, editor.showBusyPoint(c));
    ikEditStore.updateValues({ ...tools.values(c.target), ...editor.computePose(c) });
  };
  const refreshUndonePoint = (): void => {
    if (!editor.active || !editor.viewer || session.pending()) return;
    editor.onSelection(editor.viewer.selectionManager.getSnapshot(), true);
  };
  const session: RobotPointEditSession = {
    viewer: () => editor.viewer,
    currentDocument: () => getActiveEditTarget().assetDocument?.document ?? getSceneStore()?.document,
    active: c => editor.active?.node === c.node && editor.active.kind === c.kind,
    mayEdit: c => editor.mayEdit(c), refusal: c => editor.refusal(c),
    pending(value) {
      if (value !== undefined) editor._poseEditPending = value;
      return !!(editor._poseEditPending || editor.gizmo?.pending || editor.gizmo?.isDragging);
    },
    result(c, field, error) {
      if (!session.active(c)) return;
      const state = ikEditStore.getSnapshot();
      const editFeedback = { ...state?.editFeedback, [field]: { revision: (state?.editFeedback?.[field]?.revision ?? 0) + (error ? 1 : 0), error } };
      ikEditStore.updateValues({ ...(c.kind === 'ik-target' ? robotTools.current?.values(c.target) : { fields: c.adapter.fields(c) }), ...editor.computePose(c),
        editError: error, editRevision: (state?.editRevision ?? 0) + (error ? 1 : 0), editFeedback });
    },
    refresh(keepRealPose = false) {
      if (!editor.viewer) return;
      // The command has already applied its chosen branch. Refresh the editor
      // without a warm re-solve moving it to another branch or a jogged pose.
      const held = editor._holdRealPose;
      editor.onSelection(editor.viewer.selectionManager.getSnapshot(), true, keepRealPose);
      if (keepRealPose) editor._holdRealPose = held;
      if (editor.active) editor.refreshStepperSolutions(editor.active);
    },
    /** Set one world-pose component (mm / degrees) from the numeric editors. */
    setPose(c, field, value) {
      if (!Number.isFinite(value)) return;
      refreshWorldMatricesDeep(c.node);
      const p = new Vector3(), q = new Quaternion();
      // Decompose to preserve the frozen-safe orientation under mirrored parents.
      c.node.matrixWorld.decompose(p, q, new Vector3());
      if (field === 'x' || field === 'y' || field === 'z') p[field] = value / 1000;
      else {
        const euler = new Euler().setFromQuaternion(q, 'XYZ');
        const rad = value * Math.PI / 180;
        if (field === 'rx') euler.x = rad;
        else if (field === 'ry') euler.y = rad;
        else euler.z = rad;
        q.setFromEuler(euler);
      }
      return commitPointPose(session, c, p, q, field);
    },
    /** Align shortcuts: nearest local axis exactly world-down / snap to the
     *  nearest of the 24 axis-aligned world orientations. Minimal rotations. */
    alignPose(c, mode) {
      refreshWorldMatricesDeep(c.node);
      const p = new Vector3(), q = new Quaternion();
      c.node.matrixWorld.decompose(p, q, new Vector3());
      const aligned = mode === 'world' ? nearestAxisAlignedQuaternion(q) : alignClosestAxisTo(q, new Vector3(0, -1, 0));
      return commitPointPose(session, c, p, aligned, 'align');
    },
    /** Completed external commands and undo refresh parameters without moving a jogged robot. */
    observeDocument() {
      const next = getActiveEditTarget().assetDocument?.document ?? getSceneStore()?.document;
      if (next !== document) {
        ikEditStore.updateValues({ editRevision: 0, editFeedback: undefined });
        session.dispose(); document = next;
        const offCommit = document?.attachCommitHook(() => queueMicrotask(() => {
          if (document === next) refreshAuthoredPoint();
        }));
        // Tutorial finding 11.12.: an undo/redo moves the authored point back, but the robot preview kept the
        // undone pose until the point was reselected. A history step re-activates the active point exactly like
        // a reselect (a robot held on its real pose stays held); ordinary commits keep the jogged robot.
        const offHistory = document?.onHistoryChange?.(change => {
          if (change.kind === 'undo' || change.kind === 'redo') queueMicrotask(() => { if (document === next) refreshUndonePoint(); });
        });
        offDocument = () => { offCommit?.(); offHistory?.(); };
      }
      // Live viewers have no document hook. Toolbar/MCP solves must refresh the
      // selected busy point's ghost just as a quick-edit solve does.
      offCommand ??= commandRegistry.onExecuted(event => {
        if (!document && event.result.ok && (event.id.startsWith('ik.target.') || event.id.startsWith('motion.target.'))
          && event.id !== 'ik.target.toggleParameters') queueMicrotask(refreshAuthoredPoint);
      });
    },
    dispose() {
      offDocument?.(); offDocument = undefined; document = undefined;
      offCommand?.(); offCommand = undefined;
    },
  };
  return session;
}

/** World pose serialisation for a discrete window commit; the command owns its write. */
export function commitPointPose(host: RobotPointEditHost, c: IKEditCandidate, position: Vector3, rotation: Quaternion, field: IKEditField): void | Promise<void> {
  const euler = new Euler().setFromQuaternion(rotation, 'XYZ');
  const command = c.kind === 'adapter' ? c.adapter.poseCommand(c) : { id: 'ik.target.set', args: {} };
  // Adapter pose commands take the displayed millimetres; the existing IK command retains its metre wire format.
  return commitPointEdit(host, c, command.id, {
    ...command.args,
    positionJson: JSON.stringify(c.kind === 'adapter' ? position.toArray().map(value => value * 1000) : position.toArray()),
    rotationJson: JSON.stringify([euler.x, euler.y, euler.z].map(v => v * 180 / Math.PI)),
    allowUnreachable: true, storeUnreachablePose: true,
  }, field);
}

/** Track dispatch without holding the bind queue its command's writer needs.
 * The command's own drain excludes this set, so it never waits for itself. */
export function trackDocumentCommand<T>(document: object, work: () => Promise<T>): Promise<T> {
  let pending = documentCommandWork.get(document);
  if (!pending) { pending = new Set(); documentCommandWork.set(document, pending); }
  const result = work(), done = result.then(() => undefined, () => undefined);
  pending.add(done);
  void done.then(() => pending.delete(done));
  return result;
}

/** Every accepted discrete commit dispatches once; every rejection reaches its field. */
export function commitPointEdit(host: RobotPointEditHost, c: IKEditCandidate, id: string,
  args: Record<string, unknown>, field: IKEditField): void | Promise<void> {
  const viewer = host.viewer(), tools = robotTools.current, targetPath = viewer?.registry?.getPathForNode(c.node);
  if (!host.mayEdit(c)) { host.result(c, field, host.refusal(c) ?? 'The point is no longer editable'); return; }
  if (!viewer || !tools || targetPath == null) { host.result(c, field, 'The point is unavailable'); return; }
  if (host.pending()) { host.result(c, field, 'Wait for the current point edit to finish'); return; }
  // A busy edit remains ghost-only even if its run ends while the command awaits its writer.
  const keepRealPose = id === 'ik.target.solve' || !!robotMotionRefusal(c.robot, editorOwnerOf(c.robot));
  host.pending(true);
  return (async () => {
    let error: string | undefined;
    try {
      const result = await tools.command(id, { ...(c.kind === 'ik-target' ? { targetPath,
        ...(id === 'ik.target.set' || id === 'ik.target.solve' ? { pathPath: viewer.registry?.getAddressForNode(c.ikPath.node) } : {}) } : {}), ...args }, () => host.viewer() === viewer && host.mayEdit(c));
      if (!result.ok) error = result.reason ?? 'The point edit was refused';
      else if (result.value && typeof result.value === 'object' && 'ok' in result.value && result.value.ok === false) {
        error = 'refusal' in result.value ? String(result.value.refusal) : 'The point edit was refused';
      }
    } catch (e) { error = e instanceof Error ? e.message : String(e); }
    finally { host.pending(false); }
    if (host.viewer() !== viewer || !host.active(c)) return;
    host.refresh(keepRealPose); host.result(c, field, error);
  })();
}
