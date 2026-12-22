// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Vector3 } from 'three';
import type { RVViewer } from '../rv-viewer';
import type { RVMovingUnit, InstancedMovingUnit } from './rv-mu';
import type { RVTransportManager } from './rv-transport-manager';
import type { RVTransportSurface } from './rv-transport-surface';
import { CommandError, type CommandImpl, type CommandContext } from '../hmi/rv-command-registry';
import { resolveCarrierById, checkUserMovable } from './rv-mu-manipulation';
import { moveMUs, muHandRefusalCode } from './rv-hand-move-mu';
import { HandMoveError, muHandReadiness, type HandMoveRefusal } from './rv-hand-move-readiness';
type AnyMU = RVMovingUnit | InstancedMovingUnit;
interface MuGizmoView { readonly id: string; setGizmo(mus: readonly RVMovingUnit[], enabled: boolean): Promise<void> }
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const muNotFound = (id: number): string => `No carrier with id ${id} — ids come from web_query("transport.status", {}) (mus[].id)`;
export interface MuMoveArgs {
  readonly id?: number;
  readonly ids?: readonly number[];
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  /** Explicit free placement of the first node origin in world metres. Default: legacy conveyor placement. */
  readonly free?: boolean;
  readonly yawDeltaDeg?: number;
  /** Toggle runtime handles on the addressed group; no placement coordinates required. */
  readonly gizmo?: boolean;
  /** Surface node name or registry path; omitted = the surface under (x, z) whose top is nearest y. */
  readonly surface?: string | null;
}

function resolveSurface(tm: RVTransportManager, viewer: RVViewer, name: string): RVTransportSurface | null {
  for (const s of tm.surfaces) {
    if (s.node.name === name) return s;
    if (viewer.registry?.getPathForNode(s.node) === name) return s;
  }
  return null;
}

/** Among the surfaces under (x, z): the one whose top is nearest `y` (stacked levels). */
function surfaceNearY(tm: RVTransportManager, x: number, y: number, z: number): RVTransportSurface | null {
  let best: RVTransportSurface | null = null;
  let bestD = Infinity;
  for (const s of tm.surfaces) {
    s.aabb.update();
    const a = s.aabb;
    if (x < a.min.x || x > a.max.x || z < a.min.z || z > a.max.z) continue;
    const d = Math.abs(a.max.y - y);
    if (d < bestD) { bestD = d; best = s; }
  }
  return best;
}

const _movePoint = new Vector3();

function moveCarriers(ctx: CommandContext, a: MuMoveArgs): AnyMU[] | HandMoveRefusal {
  const guard = muHandReadiness(ctx.viewer);
  if (guard) return guard;
  if (a.id !== undefined && a.ids !== undefined) return { code: 'mu-invalid-ids', reason: 'Use id or ids, not both' };
  const ids = a.ids ?? [a.id];
  if (!Array.isArray(ids) || !ids.length || !ids.every(id => finite(id) && Number.isInteger(id)))
    return { code: 'mu-invalid-ids', reason: 'id or a non-empty ids list of carrier numbers is required' };
  const mus: AnyMU[] = [];
  for (const id of ids as number[]) {
    const mu = resolveCarrierById(ctx.viewer.transportManager!, id);
    if (!mu) return { code: 'mu-gone', reason: muNotFound(id) };
    const reason = checkUserMovable(ctx.viewer.transportManager!, mu);
    if (reason) return { code: muHandRefusalCode(reason), reason };
    if (!mus.includes(mu)) mus.push(mu);
  }
  return mus;
}

export const muMove: CommandImpl<MuMoveArgs, Record<string, unknown>> = {
  enabled: (ctx, a) => {
    const readiness = muHandReadiness(ctx.viewer);
    if (readiness) return { reason: readiness.reason, details: { code: readiness.code } };
    const mus = moveCarriers(ctx, a ?? {});
    if (!Array.isArray(mus)) return { reason: mus.reason, details: { code: mus.code } };
    if (a.gizmo !== undefined) return typeof a.gizmo === 'boolean' ? true : { reason: 'gizmo must be a boolean' };
    if (!finite(a.x) || !finite(a.y) || !finite(a.z)) return { reason: 'x, y and z are required (world metres)' };
    if (a.free !== undefined && typeof a.free !== 'boolean') return { reason: 'free must be a boolean' };
    if (a.free && a.surface) return { reason: 'free and surface are mutually exclusive' };
    if (a.yawDeltaDeg !== undefined && !finite(a.yawDeltaDeg)) return { reason: 'yawDeltaDeg must be finite' };
    if (a.surface) {
      const tm = ctx.viewer.transportManager as RVTransportManager;
      if (!resolveSurface(tm, ctx.viewer, a.surface)) return { reason: `Transport surface "${a.surface}" not found` };
    }
    return true;
  },
  run: async (ctx, a) => {
    const enabled = muMove.enabled(ctx, a);
    if (enabled !== true) throw new CommandError(enabled.reason, enabled.details);
    const mus = moveCarriers(ctx, a);
    if (!Array.isArray(mus)) throw new CommandError(mus.reason, { code: mus.code });
    if (a.gizmo !== undefined) {
      const plugin = ctx.viewer.getPlugin<MuGizmoView>('mu-interaction');
      if (!plugin) throw new CommandError('MU interaction is unavailable');
      await plugin.setGizmo(mus as RVMovingUnit[], a.gizmo);
      return { ids: mus.map(mu => mu.id), gizmo: a.gizmo };
    }
    const tm = ctx.viewer.transportManager as RVTransportManager;
    const surface = a.surface ? resolveSurface(tm, ctx.viewer, a.surface) : a.free ? null : surfaceNearY(tm, a.x!, a.y!, a.z!);
    try {
      const poses = moveMUs(ctx.viewer, mus, { point: _movePoint.set(a.x!, a.y!, a.z!), surface, free: a.free, yawDeltaDeg: a.yawDeltaDeg });
      ctx.viewer.markRenderDirty?.();
      const result = poses[0];
      return { ...result, position: result.position.map(v => +v.toFixed(4)), poses };
    } catch (error) {
      if (error instanceof HandMoveError) throw new CommandError(error.message, { code: error.refusal.code });
      throw error;
    }
  },
};

