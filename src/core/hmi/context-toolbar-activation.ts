// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
export const CONTEXT_DWELL_MS = 220;
export const HOLD_ZONE_PX = 110;
export const HOLD_SIDE_PX = 24;
export const CONTEXT_DRAG_PX = 4;

export interface PointerPoint { x: number; y: number }
export interface ToolbarRect { left: number; right: number; top: number; bottom: number }

export function dwellComplete(startedAt: number, now: number): boolean {
  return now - startedAt >= CONTEXT_DWELL_MS;
}

/** All geometry is in DOM client coordinates, including the measured toolbar. */
export function pointInSafeTriangle(point: PointerPoint, apex: PointerPoint, bar: ToolbarRect): boolean {
  if (apex.y === bar.top) return false;
  const t = (point.y - apex.y) / (bar.top - apex.y);
  if (t < 0 || t > 1) return false;
  const left = apex.x + (bar.left - apex.x) * t;
  const right = apex.x + (bar.right - apex.x) * t;
  return point.x >= left && point.x <= right;
}

export function pointInHoldZone(point: PointerPoint, bar: ToolbarRect): boolean {
  return point.x >= bar.left - HOLD_SIDE_PX && point.x <= bar.right + HOLD_SIDE_PX
    && point.y >= bar.top - HOLD_ZONE_PX && point.y <= bar.bottom;
}

export function isContextDrag(down: PointerPoint, current: PointerPoint): boolean {
  return (down.x - current.x) ** 2 + (down.y - current.y) ** 2 > CONTEXT_DRAG_PX ** 2;
}
