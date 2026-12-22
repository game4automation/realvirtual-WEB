// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { MovableArgs } from './movable-command-descriptors';
import { CommandError, type CommandContext, type CommandImpl } from './rv-command-registry';
import { checkMovableDraggable, HandMoveError, moveMovable, ensureOwnershipFresh, cancelMovableDrag, requireMovable, resetMovable } from '../engine/rv-hand-move';
import { movableGizmoFor } from '../engine/rv-hand-move-gizmo';
import { hoverMenuFor } from './hover-menu-registry';

/** Per dispatch identity cache: typed path is resolved ONCE, before awaiting code. */
const targets = new WeakMap<CommandContext, { args: MovableArgs; node: Object3D }>();
function target(ctx: CommandContext, args: MovableArgs): Object3D {
  const cached = targets.get(ctx);
  if (cached?.args === args) return cached.node;
  if (!args || typeof args.path !== 'string' || !args.path.trim()) throw new CommandError('path must be a non-empty string', undefined, 'invalid-args');
  const registry = ctx.viewer.registry;
  let outcome: 'missing' | 'ambiguous' | 'pending' = 'missing';
  const node = registry?.findNodeForUser(args.path, reason => { outcome = reason; })?.node;
  if (!node) {
    if (outcome === 'missing' && ctx.viewer.placements.state === 'materializing') outcome = 'pending';
    throw new CommandError(`Movable path ${outcome}: ${args.path}`, { code: `movable-path-${outcome}` }, 'disabled');
  }
  targets.set(ctx, { args, node });
  return node;
}
function commandError(error: unknown): never {
  if (error instanceof HandMoveError) throw new CommandError(error.message, { code: error.refusal.code }, error.refusal.code === 'unavailable' ? 'unavailable' : 'disabled');
  throw error;
}
export function movableCommand(action: 'move' | 'reset' | 'gizmo'): CommandImpl<MovableArgs> {
  return {
    enabled(ctx, args) {
      try {
        const node = target(ctx, args);
        const refusal = checkMovableDraggable(node, ctx.viewer);
        return refusal ? { reason: refusal.reason, details: { code: refusal.code } } : true;
      } catch (error) {
        if (error instanceof CommandError) return { reason: error.message, details: error.details, ...(error.kind === 'invalid-args' ? { kind: error.kind } : {}) };
        throw error;
      }
    },
    async run(ctx, args) {
      const node = target(ctx, args);
      const root = ctx.viewer.currentModelRoot, registry = ctx.viewer.registry, openId = ctx.viewer.documentOpenId;
      const current = () => ctx.isCurrent?.() !== false && root === ctx.viewer.currentModelRoot && registry === ctx.viewer.registry && openId === ctx.viewer.documentOpenId;
      if (!ctx.viewer.features.isDeclared('movable')) throw new CommandError('Movable feature is unavailable', undefined, 'unavailable');
      try { await ctx.viewer.features.ensure('movable', `command:movable.${action}`, current); }
      catch (error) { throw new CommandError(`Movable feature could not load: ${String(error)}`, undefined, 'unavailable'); }
      if (!current()) throw new CommandError('The model changed while Movable was loading', undefined, 'stale');
      if (!ctx.viewer.features.isActive('movable') || ctx.viewer.isPluginDisabled('movable'))
        throw new CommandError('Movable feature is inactive', undefined, 'unavailable');
      ensureOwnershipFresh(ctx.viewer);
      if (action === 'gizmo' && typeof args.on !== 'boolean') throw new CommandError('on must be a boolean', undefined, 'invalid-args');
      cancelMovableDrag(node);
      try {
        const movable = requireMovable(node, ctx.viewer);
        if (action === 'gizmo') {
          const controller = movableGizmoFor(ctx.viewer);
          if (!controller) throw new CommandError('Movable gizmo renderer is unavailable', undefined, 'unavailable');
          controller.set(node, args.on!);
          hoverMenuFor(ctx.viewer).changed();
          return { on: controller.isShown(node) };
        }
        if (action === 'reset') {
          resetMovable(movable, ctx.viewer);
          ctx.viewer.markRenderDirty();
          return { positionMm: node.position.toArray().map(v => Number((v * 1000).toFixed(6))), quaternion: node.quaternion.toArray(), frame: 'parent' };
        }
        const result = moveMovable(movable, ctx.viewer, { positionMm: args.positionMm, rotationDeg: args.rotationDeg, yawDeg: args.yawDeg, frame: args.frame });
        ctx.viewer.markRenderDirty();
        return result;
      } catch (error) { commandError(error); }
    },
  };
}
