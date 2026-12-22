// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandDescriptor, type CommandRegistry } from './rv-command-registry';

export const VIEW_OVERLAY_COMMAND = 'view.overlay';
export interface OverlayVisibilityArgs { category: string; visible: boolean }

/** Eager metadata only. The toolbar must not pull in the session command table. */
export function createOverlayCommandDescriptor(): CommandDescriptor<OverlayVisibilityArgs, unknown> {
  return {
    id: VIEW_OVERLAY_COMMAND, label: 'Overlay visibility', readOnly: false,
    scope: 'none', available: true, unavailableReason: 'Not available',
    argsSchema: { category: 'string', visible: 'boolean' },
    impl: () => import('./overlay-command-impl').then(m => m.viewOverlay),
  };
}

export function ensureOverlayCommandRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registry.get(VIEW_OVERLAY_COMMAND)) return;
  registry.register(createOverlayCommandDescriptor());
}
