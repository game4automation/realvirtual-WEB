// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import { resolveRobotPoint } from './robot-path-command-resolution';
import { pointCommandRefusal } from './robot-point-refusal';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { CommandError, type CommandImpl } from './rv-command-registry';
import { currentPose, type TeachPose } from './robot-teach';
import { robotDocumentAvailable, robotDocumentWriter } from './robot-document-writer';
import { refuseAddInPlacedContent } from '../engine/rv-placed-content';
import { robotPointDocumentRefusal } from './robot-point-document-gate';
import { externalAxisOf } from '../engine/rv-external-axis-link';
import { writeUserDataField, reapplySchemaForComponent } from './scene/rv-scene-executors';

interface PointEditArgs { targetPath: string; snapshotJson?: string; mode?: string }
function editRefusal(viewer: RVViewer, a: PointEditArgs, teach: boolean): string | null {
  const reason = pointCommandRefusal(viewer, { targetPath: a?.targetPath, need: 'edit', requireIdle: teach });
  if (reason) return reason;
  if (teach && !robotDocumentAvailable(viewer)) return 'Point document unavailable';
  const document = robotDocumentAvailable(viewer) ? robotPointDocumentRefusal() : undefined;
  if (document) return document;
  if (teach) {
    const found = resolveRobotPoint(viewer.registry, a.targetPath);
    return 'error' in found ? found.error : refuseAddInPlacedContent(viewer.registry, found.path);
  }
  return ['PointToPoint', 'PointToPointUnsynced', 'Linear'].includes(a.mode ?? '') ? null : 'Invalid interpolation mode';
}
function pointEdit(teach: boolean): CommandImpl<PointEditArgs, unknown> {
  const resolveArgs: NonNullable<CommandImpl<PointEditArgs, unknown>['resolveArgs']> = (ctx, a) => {
    const reason = editRefusal(ctx.viewer, a, teach);
    if (reason) throw new CommandError(reason, undefined, 'disabled');
    const found = resolveRobotPoint(ctx.viewer.registry, a.targetPath);
    if ('error' in found) throw new CommandError(found.error, { code: found.code }, 'disabled');
    const targetPath = found.address;
    if (!teach || a.snapshotJson !== undefined) return { ...a, targetPath };
    const pose = currentPose(found.robot);
    if (!pose) throw new Error('The current robot pose is unavailable');
    return { targetPath, snapshotJson: JSON.stringify(pose) };
  };
  return {
    enabled(ctx, a) { const reason = editRefusal(ctx.viewer, a, teach); return reason ? { reason } : true; },
    resolveArgs,
    async run(ctx, input) {
      const a = resolveArgs(ctx, input);
      const reason = editRefusal(ctx.viewer, a, teach);
      if (reason) throw new CommandError(reason, undefined, 'disabled');
      const writer = robotDocumentWriter(ctx.viewer), found = resolveRobotPoint(ctx.viewer.registry, a.targetPath);
      if ('error' in found || (teach && !writer)) throw new Error('Point document unavailable');
      const { target, robot } = found, node = target.node;
      const targetPath = found.path;
      if (!writer) {
        if (ctx.isCurrent?.() === false) throw new Error('Point document changed');
        writeUserDataField(ctx.viewer, targetPath, 'IKTarget', 'InterpolationToTarget', a.mode);
        reapplySchemaForComponent(ctx.viewer, targetPath, 'IKTarget');
        ctx.viewer.markRenderDirty();
        return { targetPath };
      }
      const assertCurrent = () => {
        const reason = editRefusal(ctx.viewer, a, teach);
        if (reason) throw new CommandError(reason, undefined, 'disabled');
        const current = resolveRobotPoint(ctx.viewer.registry, a.targetPath);
        if (ctx.isCurrent?.() === false || !writer.isCurrent() || 'error' in current || current.target !== target) throw new Error('Point document changed');
      };
      let pose: TeachPose | undefined;
      if (teach) {
        pose = JSON.parse(a.snapshotJson!);
        if (!pose || !Array.isArray(pose.world) || pose.world.length !== 16 || !pose.world.every(Number.isFinite)
          || !Array.isArray(pose.axisPos) || pose.axisPos.length !== robot.getAxisDrives().length || !pose.axisPos.every(Number.isFinite)
          || (robot.externalAxisDeclared() && (!externalAxisOf(robot) || !Number.isFinite(pose.externalAxisPos)))) throw new Error('Invalid teach snapshot');
      }
      await writer.withTransaction(teach ? 'Teach path point' : 'Set interpolation', async () => {
        assertCurrent();
        const raw = node.userData.realvirtual?.IKTarget ?? {};
        if (pose) {
          node.updateWorldMatrix(true, false);
          const local = new Matrix4().copy(node.parent?.matrixWorld ?? new Matrix4()).invert().multiply(new Matrix4().fromArray(pose.world));
          const position = new Vector3(), quaternion = new Quaternion(), scale = new Vector3();
          local.decompose(position, quaternion, scale);
          if (![...position.toArray(), ...quaternion.toArray()].every(Number.isFinite)) throw new Error('Invalid point transform');
          await writer.setTransform(targetPath, { position: position.toArray(), quaternion: quaternion.toArray() }, { position: node.position.toArray(), quaternion: node.quaternion.toArray(), scale: node.scale.toArray() });
          assertCurrent();
          await writer.setField(targetPath, 'IKTarget', 'AxisPos', [...pose.axisPos], raw.AxisPos);
          if (robot.externalAxisDeclared()) {
            await writer.setField(targetPath, 'IKTarget', 'ExternalAxisMode', 'Fixed', raw.ExternalAxisMode);
            await writer.setField(targetPath, 'IKTarget', 'ExternalAxisPos', pose.externalAxisPos, raw.ExternalAxisPos);
          }
        } else await writer.setField(targetPath, 'IKTarget', 'InterpolationToTarget', a.mode, raw.InterpolationToTarget);
        assertCurrent();
      });
      ctx.viewer.markRenderDirty();
      return { targetPath };
    },
  };
}
export const pointTeach = pointEdit(true);
export const pointInterpolation = pointEdit(false);
