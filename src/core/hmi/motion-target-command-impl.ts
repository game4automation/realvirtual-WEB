// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { CommandImpl, CommandContext } from './rv-command-registry';
import type { ConfigurationRefusal } from '../engine/rv-ik-configured-solution';
import { MOTION_TARGET_UNAVAILABLE } from './motion-command-descriptors';
import { isReleased } from '../rv-release-gate';

export type MotionReachState = 'valid' | 'failed' | 'checking' | 'unavailable';
export interface MotionReachTarget {
  address: string; name: string; variable: string; reachable: boolean | null;
  code: null | 'joint-limits' | 'unreachable' | 'rail-limits' | ConfigurationRefusal; refusal: string | null;
  singularity: { minSingularValue: number; manipulability: number; wristAngleDeg: number | null; near: string | null } | null;
  nearLimit: { axis: number; marginMm?: number; marginDeg?: number }[];
  /** plan-2404 Phase 2b: set for a grid point; `address` is then the point's occurrence address + `#k`. */
  point?: { k: number; ix: number; iy: number; iz: number };
}
export interface MotionReachResult { revision: number; state: MotionReachState; targets: readonly MotionReachTarget[] }
export function unavailableMotionReachResult(): MotionReachResult { return { revision: 0, state: 'unavailable', targets: [] }; }
type MotionTargetImpl = CommandImpl<unknown, unknown>;
interface Host { features?: { isDeclared(id: string): boolean; ensure(id: string, trigger: `command:${string}`): Promise<void> } }
const implementations = new WeakMap<object, MotionTargetImpl>();
const checkImplementations = new WeakMap<object, MotionTargetImpl>();
export function registerMotionCheckTargetsImpl(viewer: object, impl: MotionTargetImpl): () => void {
  checkImplementations.set(viewer, impl);
  return () => { if (checkImplementations.get(viewer) === impl) checkImplementations.delete(viewer); };
}
export const motionGroupCheckTargets: MotionTargetImpl = {
  enabled(ctx, args) {
    const viewer = ctx.viewer as object & Host;
    if (!isReleased('plc.motion.reachCheck') || !viewer?.features?.isDeclared('plc')) return true;
    return checkImplementations.get(viewer)?.enabled(ctx, args) ?? true;
  },
  async run(ctx, args) {
    const viewer = ctx.viewer as object & Host;
    if (!isReleased('plc.motion.reachCheck') || !viewer?.features?.isDeclared('plc')) return unavailableMotionReachResult();
    await viewer.features.ensure('plc', 'command:motion.group.checkTargets');
    if (ctx.isCurrent?.() === false) throw new Error('aborted');
    if (!isReleased('plc.motion.reachCheck')) return unavailableMotionReachResult();
    const impl = checkImplementations.get(viewer);
    if (!impl) return unavailableMotionReachResult();
    const enabled = impl.enabled(ctx, args);
    if (enabled !== true) throw new Error(enabled.reason);
    return impl.run(ctx, args);
  },
};
export function registerMotionTargetImpl(viewer: object, impl: MotionTargetImpl): () => void {
  implementations.set(viewer, impl);
  return () => { if (implementations.get(viewer) === impl) implementations.delete(viewer); };
}
export const motionGroupTargets: MotionTargetImpl = {
  enabled(ctx, args) {
    const viewer = ctx.viewer as object & Host;
    if (!viewer?.features?.isDeclared('plc')) return { reason: MOTION_TARGET_UNAVAILABLE };
    return implementations.get(viewer)?.enabled(ctx, args) ?? true;
  },
  async run(ctx, args) {
    const viewer = ctx.viewer as object & Host;
    if (!viewer?.features?.isDeclared('plc')) throw new Error(MOTION_TARGET_UNAVAILABLE);
    await viewer.features.ensure('plc', 'command:motion.group.targets');
    if (ctx.isCurrent?.() === false) throw new Error('aborted');
    const impl = implementations.get(viewer);
    if (!impl) throw new Error(MOTION_TARGET_UNAVAILABLE);
    const enabled = impl.enabled(ctx, args);
    if (enabled !== true) throw new Error(enabled.reason);
    return impl.run(ctx, args);
  },
};

/** NodeId-addressed authoring; the private feature owns the transaction. */
export interface MotionTargetSetArgs {
  target: string; positionJson?: string; rotationJson?: string; configuration?: string;
  rail?: number; automaticRail?: boolean;
}
const setImplementations = new WeakMap<object, CommandImpl<MotionTargetSetArgs, unknown>>();
export function registerMotionTargetSetImpl(viewer: object, impl: CommandImpl<MotionTargetSetArgs, unknown>): () => void {
  setImplementations.set(viewer, impl);
  return () => { if (setImplementations.get(viewer) === impl) setImplementations.delete(viewer); };
}
async function motionTargetSetBody(ctx: CommandContext) {
  const viewer = ctx.viewer as object & Host;
  if (!isReleased('robot.pointGizmo') || !viewer.features?.isDeclared('plc')) return null;
  await viewer.features.ensure('plc', 'command:motion.target.set');
  if (ctx.signal?.aborted || ctx.isCurrent?.() === false || !isReleased('robot.pointGizmo')) return null;
  return setImplementations.get(viewer) ?? null;
}
export const motionTargetSet: CommandImpl<MotionTargetSetArgs, unknown> = {
  forContext: motionTargetSetBody,
  enabled(ctx, args) { return isReleased('robot.pointGizmo') ? setImplementations.get(ctx.viewer)?.enabled(ctx, args) ?? { reason: MOTION_TARGET_UNAVAILABLE } : { reason: 'Motion target editing is unavailable (robot.pointGizmo)' }; },
  async run(ctx, args) {
    const impl = await motionTargetSetBody(ctx);
    if (!impl) throw new Error(MOTION_TARGET_UNAVAILABLE);
    const enabled = impl.enabled(ctx, args);
    if (enabled !== true) throw new Error(enabled.reason);
    return impl.run(ctx, args);
  },
};
