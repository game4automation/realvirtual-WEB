// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../rv-viewer';
import { isConnectionAddress } from '../engine/rv-connection-address';
import { commandRegistry, type ExecuteResult } from './rv-command-registry';
import { ensureConnectionCommandsRegistered } from './connection-commands';

/** Resolve UI input once; the command and its macro only ever see addresses. */
export function connectionAddressOfInput(viewer: RVViewer, input: string): string {
  const value = input.trim();
  if (isConnectionAddress(value)) return value;
  const node = viewer.registry?.getNodeExact(value);
  return (node && viewer.registry?.getAddressForNode(node)) || '';
}

export function dispatchConnectionFromPaths(
  viewer: RVViewer, source: string, target: string, type: string,
): Promise<ExecuteResult> {
  ensureConnectionCommandsRegistered();
  return commandRegistry.execute('connection.add', {
    source: connectionAddressOfInput(viewer, source),
    target: connectionAddressOfInput(viewer, target), type,
  }, { origin: 'ui', viewer });
}

let registered = false;
/**
 * Registers `connection.add` for MCP, macros and the Connections section.
 *
 * plan-2701 (R-ADD (d), W49): the former "Add connection..." entry in every component's ⋮
 * menu is gone — the section ⋮ is component management only (DESIGN.md, Section menu). The
 * add lives at the end of the Connections section ("Add connection…"), which shows for the
 * same nodes (a component that uses connections, or existing edges).
 */
export function ensureConnectionActionsRegistered(): void {
  if (registered) return;
  registered = true;
  ensureConnectionCommandsRegistered();
}
