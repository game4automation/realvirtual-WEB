// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { CommandError, type CommandImpl } from './rv-command-registry';
import { MOTION_CONNECT_FOLLOWER_UNAVAILABLE } from './motion-command-descriptors';
import { bindEditTarget, getActiveEditTarget, getEditTargetVersion } from './rv-edit-target';
import { parseNodeAddress } from '../engine/rv-node-id';
import type { NodeRegistry } from '../engine/rv-node-registry';

export interface MotionConnectFollowerArgs { group: string; index: number }
/** Address input is exact; only a human path goes through the user-input resolver. */
export function motionFollowerGroupNode(registry: NodeRegistry, input: string) {
  if (input.includes('#')) {
    const { occurrence, nodeId } = parseNodeAddress(input.trim());
    return registry.getNodeByAddress(nodeId, occurrence);
  }
  return registry.findNodeForUser(input)?.node ?? null;
}
const implementations = new WeakMap<object, CommandImpl<MotionConnectFollowerArgs>>();
export function registerMotionConnectFollowerImpl(viewer: object, impl: CommandImpl<MotionConnectFollowerArgs>): () => void {
  implementations.set(viewer, impl);
  return () => { if (implementations.get(viewer) === impl) implementations.delete(viewer); };
}
export const motionConnectFollower: CommandImpl<MotionConnectFollowerArgs> = {
  resolveArgs(ctx, args) {
    const group = typeof args?.group === 'string' ? args.group.trim() : args?.group;
    const node = typeof group === 'string' && ctx.viewer.registry ? motionFollowerGroupNode(ctx.viewer.registry, group) : null;
    return { group: node ? ctx.viewer.registry!.getAddressForNode(node) ?? group : group, index: args?.index };
  },
  enabled(ctx, args) {
    if (!ctx.viewer.features?.isDeclared('plc')) return { reason: MOTION_CONNECT_FOLLOWER_UNAVAILABLE };
    if (typeof args?.group !== 'string' || !args.group.trim() || !Number.isInteger(args.index) || args.index < 0)
      return { reason: 'group must name a MotionGroup and index must be a non-negative integer', kind: 'invalid-args' };
    return implementations.get(ctx.viewer)?.enabled(ctx, args) ?? true;
  },
  refusalResult(_ctx, _args, reason) {
    return reason === MOTION_CONNECT_FOLLOWER_UNAVAILABLE ? { ok: false, kind: 'unavailable', reason } : undefined;
  },
  async run(ctx, args) {
    if (!ctx.viewer.features?.isDeclared('plc')) throw new CommandError(MOTION_CONNECT_FOLLOWER_UNAVAILABLE, undefined, 'unavailable');
    const root = ctx.viewer.currentModelRoot, openId = ctx.viewer.documentOpenId;
    const target = bindEditTarget(getActiveEditTarget()), version = getEditTargetVersion();
    await ctx.viewer.features.ensure('plc', 'command:motion.connectFollower');
    if (ctx.isCurrent?.() === false || ctx.signal?.aborted || ctx.viewer.currentModelRoot !== root
      || ctx.viewer.documentOpenId !== openId || (ctx.viewer.modes?.activeMode ?? '') !== ctx.mode || getEditTargetVersion() !== version
      || bindEditTarget(getActiveEditTarget()).documentKey !== target.documentKey)
      throw new CommandError('The document changed while activating the PLC feature', undefined, 'stale');
    const impl = implementations.get(ctx.viewer);
    if (!impl) throw new CommandError(MOTION_CONNECT_FOLLOWER_UNAVAILABLE, undefined, 'unavailable');
    const allowed = impl.enabled(ctx, args);
    if (allowed !== true) throw new CommandError(allowed.reason, allowed.details, allowed.kind ?? 'disabled');
    return impl.run(ctx, args);
  },
};
