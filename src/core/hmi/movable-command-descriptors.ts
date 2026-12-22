// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { commandRegistry, type CommandArgType, type CommandDescriptor, type CommandRegistry } from './rv-command-registry';
import { isReleased } from '../rv-release-gate';

/** Absolute XYZ Euler input/output; Y permits only parent-Y twist of the current tilt.
 * Y yawDeg input/result use twist(q * inverse(home)), home = 0, in [0,360) deg.
 * yawDeg and rotationDeg are mutually exclusive. Snapped XYZ results retain the input branch.
 * Other rotationDeg results use least |X|+|Z| (primary on ties); replaying the current pose is a no-op.
 * XYZ rings snap their drag angle; XYZ commands snap absolute parent Euler input.
 */
export interface MovableArgs { path: string; positionMm?: number[]; rotationDeg?: number[]; yawDeg?: number; frame?: 'parent' | 'world'; on?: boolean }
export function movableDescriptors(): CommandDescriptor<MovableArgs>[] {
  return (['move', 'reset', 'gizmo'] as const).map<CommandDescriptor<MovableArgs>>(action => {
    const argsSchema: Record<string, CommandArgType> = { path: 'string' };
    if (action === 'move') { argsSchema.positionMm = 'number[]'; argsSchema.rotationDeg = 'number[]'; argsSchema.yawDeg = 'number'; argsSchema.frame = 'string'; }
    if (action === 'gizmo') argsSchema.on = 'boolean';
    return {
      id: `movable.${action}`, label: action === 'move' ? 'Move by hand (absolute positionMm / XYZ rotationDeg; parent frame default; Y: home-relative parent yawDeg [0,360), exclusive with rotationDeg; snapped XYZ keeps input branch)' : action === 'reset' ? 'Reset movable position' : 'Show or hide Movable gizmo',
      // Hiding handles may cancel a drag and restore its runtime pose.
      readOnly: false, toolClass: 'sim', scope: 'none', macro: false,
      available: true, availableNow: () => isReleased('movable.handMove'),
      unavailableReason: 'Movable hand movement is in development',
      argsSchema,
      impl: () => import('./movable-command-impl').then(module => module.movableCommand(action)),
    };
  });
}
const registered = new WeakSet<CommandRegistry>();
export function ensureMovableCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const descriptor of movableDescriptors()) registry.register(descriptor);
}
