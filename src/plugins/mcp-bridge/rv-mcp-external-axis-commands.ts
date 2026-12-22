// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Rail authoring commands. Loaded with the MCP command family, never with RobotIK. */
import type { Object3D } from 'three';
import { getActiveAssetContext } from '../../core/editor/active-asset-store';
import { requireDocument, sameDocument, isGuardError, type DocumentHandle } from '../../core/editor/rv-editor-guard-core';
import { DriveDirection, isRotation } from '../../core/engine/rv-coordinate-utils';
import type { RVDrive } from '../../core/engine/rv-drive';
import type { RVRobotIK } from '../../core/engine/rv-robot-ik';
import { externalAxisOf } from '../../core/engine/rv-external-axis-link';
import { robotInput, robotAddress } from '../../core/hmi/robot-path-command-resolution';
import { clearRobotReferenceProblems, storedRobotNode } from '../../core/engine/rv-ik-path-target';
import type { StoredReferenceLike } from '../../core/engine/rv-node-registry';
import { addressedReferenceValue } from '../../core/engine/rv-reference-live-writer';
import { isOwnedContent, referenceChain } from '../../core/engine/rv-reference-scope';
import { hasCarriedRootComponent, storedReadOptions } from '../../core/engine/rv-carried-root-keys';
import { freshOpId } from '../../core/ops/rv-op-utils';
import { enqueueDocumentEdit } from '../../core/hmi/rv-bind-queue';
import {
  CommandError, type CommandContext, type CommandDescriptor, type CommandEnabled, type CommandImpl,
} from '../../core/hmi/rv-command-registry';

export const SET_EXTERNAL_AXIS = 'ik.robot.setExternalAxis';
export const CLEAR_EXTERNAL_AXIS = 'ik.robot.clearExternalAxis';
/** A socket-content robot reports its family's existing axis; mount never overrides that relation. */
export interface SetExternalAxisArgs { robot: string; drive: string; mount?: boolean }
export interface ClearExternalAxisArgs { drive?: string; robot?: string }
type Fields = Record<string, unknown>;
interface Axis { node: Object3D; key: string; fields: Fields }
interface Failure { reason: string; details: { code: string }; kind?: 'refused' }
const failure = (code: string, message: string, kind?: 'refused'): Failure =>
  ({ reason: `${code}: ${message}`, details: { code }, ...(kind ? { kind } : {}) });
const carriedHint = 'Mount the robot under the drive (mount: true, asset editor only) or move it there in the hierarchy';
const extras = (node: Object3D): Record<string, Fields> => node.userData.realvirtual ?? {};

function inputFailure(hit: { code: string; error: string }): Failure {
  return { reason: hit.error, details: { code: hit.code } };
}

function nodeFor(ctx: CommandContext, input: string | undefined): Object3D | null {
  const hit = robotInput(ctx.viewer.registry, input);
  return 'error' in hit ? null : hit.node;
}

function pathOf(ctx: CommandContext, node: Object3D): string {
  const path = ctx.viewer.registry?.getPathForNode(node);
  if (!path) throw new CommandError('Node is no longer in the document', { code: 'document-changed' }, 'stale');
  return path;
}

function resolved(ctx: CommandContext, input: string | undefined): string {
  return robotAddress(ctx.viewer.registry, input);
}

function below(node: Object3D, ancestor: Object3D): boolean {
  for (let n = node.parent; n; n = n.parent) if (n === ancestor) return true;
  return false;
}

function axes(ctx: CommandContext): Axis[] {
  const result: Axis[] = [];
  ctx.viewer.registry?.forEachNode((_path, node) => {
    for (const [key, fields] of Object.entries(extras(node))) {
      if (/^ExternalAxis(?:_\d+)?$/.test(key) && fields && typeof fields === 'object') result.push({ node, key, fields });
    }
  });
  return result;
}

function robotOf(ctx: CommandContext, axis: Axis): Object3D | null {
  const registry = ctx.viewer.registry;
  if (!registry) return null;
  clearRobotReferenceProblems(registry, axis.node, axis.key, 'Robot');
  const ref = axis.fields.Robot as StoredReferenceLike;
  const options = storedReadOptions(axis.node, axis.key, 'Robot', ref)
    ?? (hasCarriedRootComponent(axis.node, axis.key) ? { scope: axis.node } : undefined);
  return storedRobotNode(registry, axis.node, axis.key, 'Robot', ref, options);
}

/** The family's axis-to-socket relation already owns this assignment (node-identity 9/14).
 * Read stored addresses in their field scope; neither live binding nor an asset editor is required. */
function socketAxisPlan(ctx: CommandContext, robot: Object3D, drive: Object3D | null): { axis: Axis } | Failure | null {
  const registry = ctx.viewer.registry!;
  const socket = referenceChain(robot, ctx.viewer.currentModelRoot).reverse().find(node =>
    extras(node).AssetSocket && (node !== robot || hasCarriedRootComponent(node, 'RobotIK')));
  if (!socket) return null;
  const family = registry.docOccurrenceOf(socket);
  const matches = axes(ctx).filter(axis => {
    const ref = axis.fields.Robot as StoredReferenceLike;
    if (!ref || typeof ref !== 'object' || ref.componentType !== 'AssetSocket'
      || family === null || registry.docOccurrenceOf(axis.node) !== family) return false;
    const options = storedReadOptions(axis.node, axis.key, 'Robot', ref)
      ?? (hasCarriedRootComponent(axis.node, axis.key) ? { scope: axis.node } : undefined);
    const target = registry.readStoredRef(options?.scope ? null : axis.node, ref, options);
    return target.status === 'resolved' && target.node === socket;
  });
  if (!matches.length) return failure('placed-content',
    'Create the axis in the family (rule part) or in the asset editor; an ExternalAxis is not an override of placed content (node-identity 9/14).', 'refused');
  if (matches.length > 1) return failure('external-axis-ambiguous', 'More than one ExternalAxis references this socket', 'refused');
  const axis = matches[0];
  if (drive !== axis.node) return failure('robot-already-has-external-axis',
    `The socket robot already uses the family ExternalAxis ${registry.getAddressForNode(axis.node)} on drive ${pathOf(ctx, axis.node)}`, 'refused');
  return { axis };
}

function documentOf(ctx: CommandContext): DocumentHandle | Failure {
  const handle = requireDocument(ctx.viewer, 'any');
  if (isGuardError(handle)) return failure('document-unavailable', handle.error);
  if (getActiveAssetContext()?.viewer !== ctx.viewer) return failure('document-unavailable', 'The document belongs to another viewer');
  if (handle.doc.lockOwner) return failure('document-locked', 'The document is locked; finish the active operation first');
  return handle;
}

function mountAllowed(ctx: CommandContext, handle: DocumentHandle, robot: Object3D, drive: Object3D): boolean {
  const root = ctx.viewer.currentModelRoot;
  return handle.projection === 'editor' && ctx.viewer.modes.activeMode === 'editor'
    && !ctx.viewer.lastLoadResult?.bakedAsset && !!root
    && below(robot, root) && below(drive, root)
    && isOwnedContent(robot, root) && isOwnedContent(drive, root)
    && robot !== drive && !below(drive, robot);
}

function setPlan(ctx: CommandContext, a: SetExternalAxisArgs) {
  const registry = ctx.viewer.registry;
  const robotHit = robotInput(registry, a?.robot, 'RobotIK');
  if ('error' in robotHit) return inputFailure(robotHit);
  const robot = robotHit.node;
  const driveHit = robotInput(registry, a?.drive, 'Drive');
  if ('error' in driveHit) return inputFailure(driveHit);
  const drive = driveHit.node;
  const socketPlan = socketAxisPlan(ctx, robot, drive);
  if (socketPlan) return socketPlan;
  const instance = registry!.componentOn<RVDrive>(drive, 'Drive');
  if (!drive || !instance || isRotation(instance.Direction) || instance.Direction === DriveDirection.Virtual) {
    return failure('drive-not-linear', 'drive must resolve to a linear Drive (neither rotary nor Virtual)');
  }
  const handle = documentOf(ctx);
  // mount has its own refusal even when there is no editor document at all.
  if (a.mount === true && ('reason' in handle || !mountAllowed(ctx, handle, robot, drive))) {
    return failure('mount-not-allowed', 'Mount requires owned, unbaked content in an asset editor document');
  }
  if ('reason' in handle) return handle;
  if (!below(robot, drive) && a.mount !== true) return failure('robot-not-carried', carriedHint);
  const all = axes(ctx);
  if (all.some(axis => axis.node !== drive && robotOf(ctx, axis) === robot)) {
    return failure('robot-already-has-external-axis', 'Another drive already has an ExternalAxis for this robot');
  }
  const existing = all.filter(axis => axis.node === drive);
  if (existing.length > 1) return failure('external-axis-ambiguous', 'The drive has more than one ExternalAxis');
  // Also an EXISTING ExternalAxis inside placed content is refused: writing its Robot would be a reference
  // override, and the shared write path does not yet store such a reference as an address of the outer,
  // storing document (node-identity 9, clarification plan-2410). Decision plan-2397 Phase 4, 2026-11-18.
  if (!isOwnedContent(drive, ctx.viewer.currentModelRoot)) {
    return failure('placed-content', 'Edit the ExternalAxis in the document that owns the drive');
  }
  return { handle, robot, drive, existing: existing[0], mounted: !below(robot, drive) };
}

function clearPlan(ctx: CommandContext, a: ClearExternalAxisArgs) {
  if (!a?.drive && !a?.robot) return failure('external-axis-target-required', 'Provide drive or robot');
  const robotHit = a.robot ? robotInput(ctx.viewer.registry, a.robot, 'RobotIK') : null;
  if (robotHit && 'error' in robotHit) return inputFailure(robotHit);
  const robot = robotHit?.node;
  const driveHit = a.drive ? robotInput(ctx.viewer.registry, a.drive, 'Drive') : null;
  if (driveHit && 'error' in driveHit) return inputFailure(driveHit);
  const drive = driveHit?.node;
  const matches = axes(ctx).filter(axis => a.drive ? axis.node === drive : robotOf(ctx, axis) === robot);
  if (matches.length !== 1) return failure('external-axis-not-found', 'Expected exactly one ExternalAxis for the given target');
  const axis = matches[0];
  if (a.robot && robotOf(ctx, axis) !== robot) return failure('external-axis-target-mismatch', 'drive and robot name different external axes');
  if (!isOwnedContent(axis.node, ctx.viewer.currentModelRoot)) return failure('placed-content', 'Remove the ExternalAxis in the document that owns the drive');
  const handle = documentOf(ctx);
  if ('reason' in handle) return handle;
  return { handle, axis };
}

function assertCurrent(ctx: CommandContext, handle: DocumentHandle, root: Object3D | null, mode: string | null): void {
  if (ctx.isCurrent?.() === false || !sameDocument(handle) || getActiveAssetContext()?.viewer !== ctx.viewer
    || ctx.viewer.currentModelRoot !== root || ctx.viewer.modes.activeMode !== mode) {
    throw new CommandError('The document changed while loading the external-axis feature', { code: 'document-changed' }, 'stale');
  }
}

function check<T extends object>(plan: T | Failure): T {
  if ('reason' in plan) throw new CommandError(plan.reason, plan.details, plan.kind);
  return plan;
}

const setImpl: CommandImpl<SetExternalAxisArgs, unknown> = {
  enabled: (ctx, a): CommandEnabled => { const p = setPlan(ctx, a); return 'reason' in p ? p : true; },
  resolveArgs: (ctx, a) => ({ robot: robotAddress(ctx.viewer.registry, a?.robot, 'RobotIK'), drive: robotAddress(ctx.viewer.registry, a?.drive, 'Drive'), mount: a?.mount === true }),
  async run(ctx, a) {
    const before = check(setPlan(ctx, a));
    if ('axis' in before) {
      return { ok: true, applied: [], externalAxis: { address: ctx.viewer.registry!.getAddressForNode(before.axis.node),
        drive: pathOf(ctx, before.axis.node), role: before.axis.fields.Role } };
    }
    const root = ctx.viewer.currentModelRoot;
    const mode = ctx.viewer.modes.activeMode;
    await ctx.viewer.features.ensure('external-axis', `command:${SET_EXTERNAL_AXIS}`);
    return enqueueDocumentEdit(before.handle.doc, async () => {
      assertCurrent(ctx, before.handle, root, mode);
      const p = check(setPlan(ctx, a));
      if ('axis' in p || p.robot !== before.robot || p.drive !== before.drive) throw new CommandError('Target changed during activation', undefined, 'stale');
      const doc = p.handle.doc;
      await doc.withTransaction('Set robot external axis', async () => {
        if (p.mounted) {
          // Exactly the editor.reparent operation: reference-safe, world-preserving and undoable.
          const moved = await doc.reparentNodesDetailed([pathOf(ctx, p.robot)], pathOf(ctx, p.drive));
          if (moved.moved.length !== 1) throw new CommandError('mount-not-allowed: The editor could not move this robot', { code: 'mount-not-allowed' });
        }
        const path = pathOf(ctx, p.drive);
        const reference = addressedReferenceValue(ctx.viewer.registry!, p.drive, 'ExternalAxis', 'Robot', {
          type: 'ComponentReference', componentType: 'RobotIK', path: pathOf(ctx, p.robot),
        }) as Fields;
        if (typeof reference.address !== 'string' || 'path' in reference) {
          throw new CommandError('Robot reference cannot be stored as an address', { code: 'robot-reference-unavailable' });
        }
        if (p.existing) {
          await doc.setFieldAwaited(path, p.existing.key, 'Robot', reference, p.existing.fields.Robot);
          await doc.setFieldAwaited(path, p.existing.key, 'Role', 'RobotBase', p.existing.fields.Role);
        } else {
          await doc.applyOp({ id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'addComponent',
            nodePath: path, componentType: 'ExternalAxis', fields: { Robot: reference, Role: 'RobotBase' } });
        }
        assertCurrent(ctx, p.handle, root, mode);
        const stored = extras(p.drive)[p.existing?.key ?? 'ExternalAxis'];
        if (stored?.Role !== 'RobotBase' || JSON.stringify(stored.Robot) !== JSON.stringify(reference)) {
          throw new CommandError('ExternalAxis assignment did not land in the document', { code: 'external-axis-write-failed' });
        }
      });
      return { ok: true, drive: pathOf(ctx, p.drive), robot: pathOf(ctx, p.robot), mounted: p.mounted };
    });
  },
};

const clearImpl: CommandImpl<ClearExternalAxisArgs, unknown> = {
  enabled: (ctx, a): CommandEnabled => { const p = clearPlan(ctx, a); return 'reason' in p ? p : true; },
  resolveArgs(ctx, a) {
    const p = clearPlan(ctx, a);
    if ('reason' in p) throw new CommandError(p.reason, p.details, p.kind);
    const robot = robotOf(ctx, p.axis);
    return { drive: resolved(ctx, pathOf(ctx, p.axis.node)), ...(robot ? { robot: resolved(ctx, pathOf(ctx, robot)) } : {}) };
  },
  async run(ctx, a) {
    const before = check(clearPlan(ctx, a));
    const root = ctx.viewer.currentModelRoot;
    const mode = ctx.viewer.modes.activeMode;
    await ctx.viewer.features.ensure('external-axis', `command:${CLEAR_EXTERNAL_AXIS}`);
    return enqueueDocumentEdit(before.handle.doc, async () => {
      assertCurrent(ctx, before.handle, root, mode);
      const p = check(clearPlan(ctx, a));
      if (p.axis.node !== before.axis.node) throw new CommandError('Target changed during activation', undefined, 'stale');
      const robot = robotOf(ctx, p.axis);
      const drive = pathOf(ctx, p.axis.node);
      await p.handle.doc.withTransaction('Clear robot external axis', async () => {
        await p.handle.doc.applyOp({ id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'removeComponent',
          nodePath: drive, componentType: p.axis.key, prevFields: { ...p.axis.fields } });
        assertCurrent(ctx, p.handle, root, mode);
        if (extras(p.axis.node)[p.axis.key]) {
          throw new CommandError('ExternalAxis removal did not land in the document', { code: 'external-axis-write-failed' });
        }
      });
      return { ok: true, drive, robot: robot ? pathOf(ctx, robot) : null, mounted: false };
    });
  },
};

export function createExternalAxisCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  return [
    { id: SET_EXTERNAL_AXIS, label: 'Set robot external axis', argsSchema: { robot: 'string', drive: 'string', mount: 'boolean' }, eagerImpl: setImpl },
    { id: CLEAR_EXTERNAL_AXIS, label: 'Clear robot external axis', argsSchema: { drive: 'string', robot: 'string' }, eagerImpl: clearImpl },
  ].map(spec => ({ ...spec, scope: 'none', macro: true, readOnly: false, toolClass: 'edit',
    available: true, unavailableReason: 'Not available', impl: async () => spec.eagerImpl,
  } as unknown as CommandDescriptor<never, unknown>));
}

/** Keep the large robot-tools file limited to registration; extend its state query here. */
export function withExternalAxisState(descriptor: CommandDescriptor<never, unknown>): CommandDescriptor<never, unknown> {
  if (descriptor.id !== 'ik.robot.state') return descriptor;
  return { ...descriptor, impl: async () => {
    const original = await descriptor.impl();
    if (!original) return null;
    return { ...original, async run(ctx, args) {
      const value = await original.run(ctx, args) as Fields;
      const node = nodeFor(ctx, typeof value.path === 'string' ? value.path : undefined);
      const robot = node && ctx.viewer.registry?.componentOn<RVRobotIK>(node, 'RobotIK');
      const link = robot && externalAxisOf(robot);
      return link ? { ...value, externalAxis: { drive: pathOf(ctx, link.drive.node),
        positionMm: link.drive.currentPosition, role: 'RobotBase' } } : value;
    } };
  } };
}
