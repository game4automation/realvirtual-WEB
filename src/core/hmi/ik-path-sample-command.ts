// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * `ik.path.setSampleActive` (plan-2585): the session switch of a sample path (`IKPath.Role = Sample`).
 * A runtime action like `ik.path.run`: nothing is written to the document, no history step, no macro
 * line (commands-mcp 3, 6); the derived sample state stays derived (node-identity 14). The rule lives
 * here, on the arguments (commands-mcp 1): every refusal is named and is the same for the Inspector
 * action and for MCP.
 */

import { robotComponent, robotInputError } from './robot-path-command-resolution';
import { CommandError, type CommandImpl } from './rv-command-registry';
import type { RVIKPath } from '../engine/rv-ik-path';
import { robotTools } from '../engine/rv-robot-tools-port';

export interface SampleActiveArgs { pathPath?: string; active?: unknown }

function refusal(registry: import('../engine/rv-node-registry').NodeRegistry | null | undefined, a: SampleActiveArgs | undefined):
  { reason: string } | { path: RVIKPath } {
  const pathPath = typeof a?.pathPath === 'string' ? a.pathPath.trim() : '';
  const path = robotComponent(registry, pathPath, 'IKPath');
  if (!path) return { reason: robotInputError(registry, pathPath, 'IKPath')! };
  if (path.Role !== 'Sample') return { reason: `The IKPath "${pathPath}" is not a sample path (Role is ${path.Role}).` };
  if (typeof a?.active !== 'boolean') return { reason: 'active must be true or false.' };
  if (!robotTools.current?.sample) return { reason: 'Robot tools are loading' };
  return { path };
}

export const ikPathSetSampleActive: CommandImpl<SampleActiveArgs, { pathPath: string; active: boolean; state: string | null }> = {
  enabled(ctx, a) {
    const r = refusal(ctx.viewer.registry, a);
    return 'reason' in r ? { reason: r.reason } : true;
  },
  run(ctx, a) {
    const r = refusal(ctx.viewer.registry, a);
    if ('reason' in r) throw new CommandError(r.reason, undefined, 'disabled');
    robotTools.current!.sample!.set(r.path, a!.active as boolean);
    return { pathPath: a!.pathPath!.trim(), active: a!.active as boolean, state: robotTools.current!.sample!.state(r.path) };
  },
};
