// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Dependency-free (no React / MUI) so engine code and node tests can share the one definition of "compact".

/**
 * Compact-layout breakpoint (px). Viewports NARROWER than this use the compact
 * mobile layout (bottom tab bar, fullscreen panels, horizontal library strip);
 * viewports this wide or wider use the standard desktop dock.
 *
 * The layout decision is purely WIDTH-based (not touch-based) so large tablets
 * — which have plenty of room for the standard dock — get the desktop layout
 * even though they are touch devices. Only genuinely narrow screens (phones,
 * small tablets in portrait) fall back to the compact layout.
 */
export const MOBILE_BREAKPOINT = 900;

/** Pure predicate: should this viewport width use the compact mobile layout?
 *  Exported for testing and for non-React callers (plugins reading innerWidth). */
export function isCompactWidth(width: number): boolean {
  return width < MOBILE_BREAKPOINT;
}

/** Non-React read of `useMobileLayout`: the same media query, evaluated now.
 *  Used by the start layout so "no extra windows" and FloatingPanel's fullscreen mode mean the same thing. */
export function isCompactViewport(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') return window.matchMedia(`(max-width:${MOBILE_BREAKPOINT - 1}px)`).matches;
  return isCompactWidth(window.innerWidth);
}
