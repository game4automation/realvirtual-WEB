// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { closesPoint, pointReference, recoverInsert, solvePoint, type PointOutcome } from './robot-point-policy';
import { railSolveOpts } from './robot-point-external';
import { pointCommandRefusal } from './robot-point-refusal';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { CommandError, type CommandContext, type CommandImpl } from './rv-command-registry';
import type { RuntimeNodeSpec } from '../engine/rv-scene-loader';
import { robotComponent, robotAddress } from './robot-path-command-resolution';
import { resolveIKPathTarget } from '../engine/rv-ik-path-target';
import type { IKTargetEditCandidate } from '../engine/rv-external-axis-types';
import { refuseAddInPlacedContent } from '../engine/rv-placed-content';
import { editorOwnerOf, robotMotionRefusal } from '../engine/rv-robot-point-editor';
import { externalAxisOf } from '../engine/rv-external-axis-link';
import { resolveAxisPositions } from '../engine/rv-axis-angle-utils';
import { rawInsertSolutions, targetEdit } from './rv-ik-target-edit-external';
import { newNodeId } from '../engine/rv-node-id';
import { robotDocumentWriter } from './robot-document-writer';
import { relativeAddress } from '../engine/rv-reference-writer';

export interface PointInsertArgs {
  pathPath: string;
  targetPath: string;
  where: 'before' | 'after';
  /** Resolved macro values: replay does not solve or read another preview pose. */
  spec?: RuntimeNodeSpec;
  nodeId?: string;
  index?: number;
  replay?: boolean;
  decision?: PointOutcome['decision'];
}

function insertion(ctx: CommandContext, a: PointInsertArgs) {
  const gate = pointCommandRefusal(ctx.viewer, { targetPath: a?.targetPath, pathPath: a?.pathPath, need: 'edit' });
  if (gate) throw new Error(gate);
  const registry = ctx.viewer.registry;
  const path = robotComponent(registry, a?.pathPath, 'IKPath');
  const target = robotComponent(registry, a?.targetPath, 'IKTarget');
  const robot = path?.robot, parent = target?.node.parent;
  if (!registry || !path || !target || !robot || !parent || !path.targets.includes(target)) throw new Error('targetPath must belong to pathPath');
  if (robot.externalAxisDeclared() && !externalAxisOf(robot)) throw new Error(robot.externalAxisRefusal() ?? 'External axis is unresolved');
  if (a.where !== 'before' && a.where !== 'after') throw new Error('where must be before or after');
  const parentPath = registry.getPathForNode(parent);
  if (parentPath == null) throw new Error('The point parent is unavailable');
  const refusal = refuseAddInPlacedContent(registry, parentPath)
    ?? refuseAddInPlacedContent(registry, registry.getPathForNode(path.node)!)
    ?? robotMotionRefusal(robot, editorOwnerOf(robot));
  if (refusal) throw new Error(refusal);
  return { registry, path, target, robot, parent, parentPath };
}

function resolveInsert(ctx: CommandContext, a: PointInsertArgs): PointInsertArgs {
  const { registry, path, target, robot, parent } = insertion(ctx, a);
  const pathPath = robotAddress(registry, a.pathPath, 'IKPath'), targetPath = robotAddress(registry, a.targetPath, 'IKTarget');
  const parentAddress = registry.getAddressForNode(parent);
  if (!parentAddress) throw new Error('The point parent has no address');
  if (a.spec) {
    const recorded = robotAddress(registry, a.spec.parentPath);
    if (recorded !== parentAddress) throw new Error('The point parent changed');
    return { ...a, pathPath, targetPath, nodeId: a.nodeId ?? newNodeId(), spec: { ...a.spec, parentPath: recorded } };
  }
  const idx = path.targets.indexOf(target), p = new Vector3(), q = new Quaternion(), scale = new Vector3();
  target.node.matrixWorld.decompose(p, q, scale);
  const neighbor = path.targets[a.where === 'before' ? idx - 1 : idx + 1]?.node;
  if (neighbor) {
    const np = new Vector3(), nq = new Quaternion(), ns = new Vector3();
    neighbor.matrixWorld.decompose(np, nq, ns); p.lerp(np, .5); q.slerp(nq, .5);
  } else p.addScaledVector(new Vector3(1, 0, 0).applyQuaternion(q), .15 * (scale.x || 1));
  const world = new Matrix4().compose(p, q, scale);
  const c: IKTargetEditCandidate = { kind: 'ik-target', node: target.node, target, robot, ikPath: path,
    params: robot.getOpwParams(), drives: robot.getAxisDrives() };
  const previous = path.targets[a.where === 'before' ? idx - 1 : idx];
  const ref = pointReference(robot, previous);
  // The predecessor seeds the arm. The new point inherits the source's rail settings.
  const solved = solvePoint(robot, world, ref, undefined, railSolveOpts(robot, target));
  if (!solved.reachable && solved.limitRejected && !externalAxisOf(robot) && !robot.externalAxisDeclared()) {
    const recovered = recoverInsert(robot, ref, rawInsertSolutions(c, world, ref.seed) ?? []);
    if (recovered) {
      solved.reachable = true;
      solved.angles = recovered.angles;
      solved.decision = recovered;
    }
  }
  let fields: Record<string, unknown> | null = targetEdit.insert(c, world, solved);
  if (!fields) throw new Error('The inserted point has no valid configuration within joint limits');
  const component = { ...(target.node.userData.realvirtual?.IKTarget ?? {}) };
  for (const key of ['gripTarget', 'fixer', 'SetSignal', 'WaitForSignal']) delete component[key];
  // Tutorial finding 11.12.: a point born without replay angles is skipped by Run. When the new pose
  // has no solution (unreachable, or no live solver for this robot), the point is born on the source
  // point's pose with its angles instead, so it always replays; the user drags it from there.
  const sourceAngles = component.AxisPos;
  if (!(fields.AxisPos as unknown[] | undefined)?.length && Array.isArray(sourceAngles) && sourceAngles.length) {
    world.copy(target.node.matrixWorld); fields = {}; solved.decision = undefined;
  }
  new Matrix4().copy(parent.matrixWorld).invert().multiply(world).decompose(p, q, scale);
  Object.assign(component, fields);
  let name = `Point${path.targets.length + 1}`, suffix = 1;
  while (parent.children.some(node => node.name === name)) name = `Point${path.targets.length + 1}_${suffix++}`;
  const refs = path.node.userData.realvirtual?.IKPath?.Path;
  const rawIndex = Array.isArray(refs) ? refs.findIndex(ref => resolveIKPathTarget(registry, path.node, ref) === target) : -1;
  if (rawIndex < 0) throw new Error('The point is no longer in the path');
  return { pathPath, targetPath, where: a.where, decision: solved.decision, nodeId: newNodeId(),
    index: a.where === 'before' ? rawIndex : rawIndex + 1,
    spec: { parentPath: parentAddress, name, position: p.toArray(), quaternion: q.toArray(), scale: scale.toArray(),
      components: { IKTarget: component } } };
}

export const robotPointInsert: CommandImpl<PointInsertArgs, Record<string, unknown>> = {
  enabled(ctx, a) {
    try { insertion(ctx, a); return true; }
    catch (error) { return { reason: error instanceof Error ? error.message : String(error) }; }
  },
  resolveArgs: resolveInsert,
  recordedArgs({ decision: _decision, ...stored }) { return { ...stored, replay: true }; },
  async run(ctx, input) {
    const writer = robotDocumentWriter(ctx.viewer), a = resolveInsert(ctx, input);
    const { registry, path, robot, parent, parentPath } = insertion(ctx, a);
    const spec = a.spec!, refs = path.node.userData.realvirtual?.IKPath?.Path;
    if (!writer || !Array.isArray(refs) || !Number.isInteger(a.index) || a.index! < 0 || a.index! > refs.length
      || spec.parentPath !== registry.getAddressForNode(parent) || !spec.name || /[\\/]/.test(spec.name)
      || !Array.isArray(spec.position) || spec.position.length !== 3
      || !Array.isArray(spec.quaternion) || spec.quaternion.length !== 4
      || !Array.isArray(spec.scale) || spec.scale.length !== 3
      || Object.keys(spec.components).length !== 1 || !spec.components.IKTarget
      || [...spec.position, ...spec.quaternion, ...spec.scale].some(n => !Number.isFinite(n))) throw new Error('The resolved insertion is invalid');
    const angles = spec.components.IKTarget.AxisPos;
    if (!Array.isArray(angles) || (angles.length && (angles.length !== robot.getAxisDrives().length
      || !resolveAxisPositions(angles, robot.getAxisDrives())))) throw new Error('The inserted point violates joint limits');
    const rail = externalAxisOf(robot), railPosition = spec.components.IKTarget.ExternalAxisPos;
    if (rail && railPosition !== undefined && (!Number.isFinite(railPosition) || typeof railPosition !== 'number'
      || (rail.drive.UseLimits && (railPosition < rail.drive.LowerLimit || railPosition > rail.drive.UpperLimit)))) throw new Error('The inserted point violates external axis limits');
    if (a.replay && angles.length) {
      parent.updateWorldMatrix(true, false);
      const world = parent.matrixWorld.clone().multiply(new Matrix4().compose(
        new Vector3().fromArray(spec.position), new Quaternion().fromArray(spec.quaternion), new Vector3().fromArray(spec.scale)));
      if (!closesPoint(robot, world, angles, rail ? Number(railPosition) : undefined)) throw new Error('frozen-angles-mismatch');
    }
    const nodePath = `${parentPath}/${spec.name}`;
    await writer.withTransaction('Insert path point', async () => {
      if (ctx.isCurrent?.() === false) throw new Error('Document changed while inserting a point');
      insertion(ctx, a);
      const currentRefs = path.node.userData.realvirtual?.IKPath?.Path;
      if (!Array.isArray(currentRefs) || a.index! > currentRefs.length) throw new Error('Path membership changed while inserting a point');
      await writer.createNode({ ...spec, parentPath }, { nodeId: a.nodeId! });
      // Node-identity rules 1, 4, 7 (as Teach and b149ee45c): the entry stores the target's address
      // relative to the IKPath's document occurrence, so it also resolves inside a placement.
      const node = registry.getNodeExact(nodePath), absolute = node && registry.getAddressForNode(node);
      const occurrence = registry.docOccurrenceOf(path.node);
      const address = absolute && occurrence !== null ? relativeAddress(occurrence, absolute) : null;
      if (!node || !address) throw new CommandError('The inserted path point could not be created', { code: 'ik-insert-point-create' }, 'disabled');
      const next = [...currentRefs];
      next.splice(a.index!, 0, { type: 'ComponentReference', componentType: 'IKTarget', address });
      await writer.setField(registry.getPathForNode(path.node)!, 'IKPath', 'Path', next, currentRefs);
      path.rebuildTargets(registry);
      if (!path.targets.some(target => target.node === node)) throw new CommandError('The inserted point could not be added to the path', { code: 'ik-insert-point-bind' }, 'disabled');
      if (ctx.isCurrent?.() === false) throw new Error('Document changed while inserting a point');
    });
    ctx.viewer.markRenderDirty();
    return { created: true, path: nodePath, pathPath: a.pathPath, index: a.index, ...a.decision };
  },
};
