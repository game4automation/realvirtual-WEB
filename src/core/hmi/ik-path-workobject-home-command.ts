// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { robotComponent, robotInputError } from './robot-path-command-resolution';
import { componentFieldRefusal } from '../engine/rv-component-registry';
import { componentMutationRefusal } from '../rv-view-lock-policy';
import { getActiveEditTarget, getActivePersistenceTarget } from './rv-edit-target';
import { robotDocumentAvailable, robotDocumentWriter, type RobotDocumentWriter } from './robot-document-writer';
import { robotPointDocumentRefusal } from './robot-point-document-gate';
import { runLeaseBlocker } from './rv-run-lease';
import { registerWorkObjectHomeWriteRule, workObjectHomeRefusal } from './rv-workobject-home-rule';
import { CommandError, type CommandContext, type CommandImpl } from './rv-command-registry';

export interface WorkObjectHomeArgs { path: string; pos: [number, number, number]; rot: [number, number, number] }
const vector = (v: readonly number[]) => ({ x: v[0], y: v[1], z: v[2] });
function target(ctx: CommandContext, path: string) {
  return robotComponent(ctx.viewer.registry, path, 'IKPath')?.node;
}
function tuple(v: unknown): v is [number, number, number] {
  return Array.isArray(v) && v.length === 3 && Array.from(v).every((n: unknown) => typeof n === 'number' && Number.isFinite(n));
}

/** The same admission is used by the inspector button and both command origins. */
export function workObjectHomeCommandRefusal(ctx: CommandContext, args: WorkObjectHomeArgs): string | undefined {
  if (!args || Object.keys(args).some(key => !['path', 'pos', 'rot'].includes(key)) || !tuple(args.pos) || !tuple(args.rot))
    return 'Expected { path: full IKPath path or address, pos: three finite numbers (mm), rot: three finite numbers (deg) }';
  if (args.rot.some(n => n < -360 || n > 360)) return 'WorkObject home rotation must be between -360 and 360 degrees';
  const registry = ctx.viewer.registry, node = target(ctx, args.path);
  if (!registry || !node) return robotInputError(registry, args.path, 'IKPath');
  const placed = workObjectHomeRefusal({ registry, node });
  if (placed) return placed;
  const locked = componentMutationRefusal() ?? runLeaseBlocker()?.reason ?? robotPointDocumentRefusal();
  if (locked) return locked;
  const editTarget = getActiveEditTarget();
  if (!editTarget.available || !robotDocumentAvailable(ctx.viewer)) return 'No editable document is open';
  if (getActivePersistenceTarget() === 'variant' && !editTarget.setFieldAsync) return 'Active variant target cannot confirm field writes';
  for (const [field, value] of Object.entries({ WorkObjectHomePos: vector(args.pos), WorkObjectHomeRot: vector(args.rot) })) {
    const verdict = editTarget.trySetField?.(registry.getPathForNode(node)!, 'IKPath', field, value);
    if (verdict && !verdict.ok) return verdict.reason;
  }
  const data: Record<string, unknown> = node.userData.realvirtual?.IKPath ?? {};
  return componentFieldRefusal('IKPath', data, { WorkObjectHomePos: vector(args.pos), WorkObjectHomeRot: vector(args.rot) },
    registry.getPathForNode(node) ?? '', { registry, node }) ?? undefined;
}

registerWorkObjectHomeWriteRule();
export const ikPathSetWorkObjectHome: CommandImpl<WorkObjectHomeArgs, WorkObjectHomeArgs> = {
  enabled(ctx, args) { const reason = workObjectHomeCommandRefusal(ctx, args); return reason ? { reason } : true; },
  resolveArgs(ctx, args) {
    const reason = workObjectHomeCommandRefusal(ctx, args);
    if (reason) throw new CommandError(reason, undefined, 'disabled');
    return { path: ctx.viewer.registry!.getAddressForNode(target(ctx, args.path)!)!, pos: [...args.pos], rot: [...args.rot] };
  },
  async run(ctx, input) {
    const args = this.resolveArgs!(ctx, input), registry = ctx.viewer.registry!, node = target(ctx, args.path)!;
    const editTarget = getActiveEditTarget(), key = editTarget.documentKey;
    const writer: Pick<RobotDocumentWriter, 'isCurrent' | 'withTransaction' | 'setField'> | undefined = getActivePersistenceTarget() === 'variant'
      ? { isCurrent: () => getActiveEditTarget() === editTarget && editTarget.documentKey === key,
        withTransaction: editTarget.withTransaction.bind(editTarget),
        setField: async (...args: Parameters<RobotDocumentWriter['setField']>) => { await editTarget.setFieldAsync!(...args); } }
      : robotDocumentWriter(ctx.viewer);
    if (!writer) throw new CommandError('No editable document is open', undefined, 'disabled');
    const assertCurrent = () => {
      if (ctx.isCurrent?.() === false || ctx.viewer.registry !== registry || target(ctx, args.path) !== node
        || getActiveEditTarget() !== editTarget || !writer.isCurrent())
        throw new CommandError('Document or IKPath changed while setting the home', undefined, 'stale');
      const reason = workObjectHomeCommandRefusal(ctx, args);
      if (reason) throw new CommandError(reason, undefined, 'disabled');
    };
    await writer.withTransaction('Set WorkObject home', async () => {
      assertCurrent();
      const path = registry.getPathForNode(node)!, data: Record<string, unknown> = node.userData.realvirtual.IKPath;
      await writer.setField(path, 'IKPath', 'WorkObjectHomePos', vector(args.pos), data.WorkObjectHomePos);
      assertCurrent();
      await writer.setField(path, 'IKPath', 'WorkObjectHomeRot', vector(args.rot), data.WorkObjectHomeRot);
      assertCurrent();
    });
    return args;
  },
};
