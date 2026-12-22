// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The IKPath component action "Enable sample" / "Disable sample" (plan-2585): a view of the
 * command `ik.path.setSampleActive` (ui-surfaces 8, commands-mcp 2), shown only on a sample path
 * (`Role = Sample`). Registered app-wide once by the robot tools feature and gated by its own
 * predicate (`componentActionRegistry` has no unregister, ui-surfaces 6 legacy note).
 */

import { componentActionRegistry, type ComponentActionContext } from './rv-component-action-registry';
import { commandRegistry } from './rv-command-registry';
import { robotTools } from '../engine/rv-robot-tools-port';
import type { RVIKPath } from '../engine/rv-ik-path';

const ID = 'ik.path.setSampleActive';
const pathOf = (ctx: ComponentActionContext): RVIKPath | null =>
  ctx.viewer.registry?.getByPath<RVIKPath>('IKPath', ctx.nodePath) ?? null;
/** The next value of the switch: enable unless it is on now. */
const next = (ctx: ComponentActionContext): boolean => {
  const path = pathOf(ctx);
  return !path || robotTools.current?.sample?.state(path) !== 'enabled';
};

let registered = false;
export function registerIkPathSampleAction(): void {
  if (registered) return;
  registered = true;
  componentActionRegistry.register('IKPath', [{
    id: ID,
    label: ctx => next(ctx) ? 'Enable sample' : 'Disable sample',
    tooltip: 'Run and draw this example path for the current session even though the robot has a program of its own. Not saved.',
    visible: ctx => pathOf(ctx)?.Role === 'Sample',
    command: { id: ID, args: ctx => ({ pathPath: ctx.nodePath, active: next(ctx) }) },
    onClick: ctx => { void commandRegistry.execute(ID, { pathPath: ctx.nodePath, active: next(ctx) }, { viewer: ctx.viewer, origin: 'ui' }); },
  }]);
}
