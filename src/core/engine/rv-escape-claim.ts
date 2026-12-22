// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-escape-claim — the question every scene-level Escape consumer asks before it
 * acts (plan-2578, contract ui-surfaces W8): "did something else claim this key?"
 *
 * Dependency-free on purpose: engine code (selection, robot jog, viewer boot) and
 * plugins ask here without pulling the HMI window stack into their graph (the
 * embed runtime has no windows). The HMI window stack (`core/hmi/window-stack.ts`)
 * installs the provider when it loads: an open menu, popover, dialog, overlay or
 * floating window, or a target inside a MUI modal, claims the key. Without a
 * window stack only a consumed key (`defaultPrevented`) counts.
 */

let provider: ((e: KeyboardEvent) => boolean) | null = null;

/** Installed once by the window stack. */
export function setEscapeClaimProvider(p: ((e: KeyboardEvent) => boolean) | null): void {
  provider = p;
}

/** True when the event was already consumed or a window claims it — a scene tool must then do nothing. */
export function isEscapeClaimed(e: KeyboardEvent): boolean {
  return e.defaultPrevented || (provider?.(e) ?? false);
}
