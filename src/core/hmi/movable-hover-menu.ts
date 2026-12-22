// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import OpenWith from '@mui/icons-material/OpenWith';
import RestartAlt from '@mui/icons-material/RestartAlt';
import type { Object3D } from 'three';
import type { HoverMenuContext, HoverMenuEntry } from './hover-menu-registry';
import { movableGizmoFor } from '../engine/rv-hand-move-gizmo';

/** Ancestor-only lookup on the existing hover result; never a scene pick or scan. */
function target(ctx: HoverMenuContext): Object3D | null {
  if (ctx.viewer.modes?.activeMode !== 'hmi') return null;
  for (let node: Object3D | null = ctx.contentNode ?? ctx.node; node; node = node.parent)
    if (ctx.viewer.registry?.componentOn(node, 'Movable')) return node;
  return null;
}
export function movableHoverEntries(): readonly HoverMenuEntry[] {
  const path = (ctx: HoverMenuContext) => { const node = target(ctx); return node && ctx.viewer.registry?.getPathForNode(node); };
  const shown = (ctx: HoverMenuContext) => { const node = target(ctx); return !!node && !!movableGizmoFor(ctx.viewer)?.isShown(node); };
  return [
    { id: 'move', label: 'Move', shortLabel: 'Move', icon: OpenWith, order: 30, group: 'motion',
      appliesTo: ctx => !!target(ctx), state: ctx => shown(ctx) ? 'active' : 'unknown',
      command: { id: 'movable.gizmo', args: ctx => ({ path: path(ctx), on: !shown(ctx) }) } },
    { id: 'reset', label: 'Reset position', shortLabel: 'Reset', icon: RestartAlt, order: 40, group: 'motion',
      appliesTo: ctx => !!target(ctx), command: { id: 'movable.reset', args: ctx => ({ path: path(ctx) }) } },
  ];
}
