// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** One cached priority decision at every canvas cursor writer. No pick or model lookup. */
const states = new WeakMap<object, { dragging: number; ready: boolean }>();
function stateFor(canvas: object): { dragging: number; ready: boolean } {
  let state = states.get(canvas);
  if (!state) { state = { dragging: 0, ready: false }; states.set(canvas, state); }
  return state;
}
export function setHandMoveCursor(canvas: object, dragging: boolean, ready: boolean): void {
  const state = stateFor(canvas);
  state.dragging = (state.dragging & ~1) | (dragging ? 1 : 0);
  state.ready = ready;
}
/** Other existing movers share the active-drag priority without a model lookup. */
export function setHandMoveDragCursor(canvas: object, owner: 'mu' | 'gizmo', active: boolean): void {
  const state = stateFor(canvas), bit = owner === 'mu' ? 2 : 4;
  state.dragging = active ? state.dragging | bit : state.dragging & ~bit;
}
export function handMoveCursor(canvas: object, fallback: string | null = null): string | null {
  const state = states.get(canvas);
  return state?.dragging ? 'grabbing' : state?.ready ? 'grab' : fallback;
}
export function clearHandMoveCursor(canvas: object): void {
  const state = states.get(canvas);
  if (!state) return;
  state.dragging &= ~1; state.ready = false;
  if (!state.dragging) states.delete(canvas);
}
