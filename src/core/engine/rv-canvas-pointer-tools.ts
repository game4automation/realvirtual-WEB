// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Canvas tools publish ownership before capture-phase consumers pick handles. */
export const canvasPointerTools = new WeakMap<HTMLElement, Set<(e: PointerEvent) => boolean>>();
export function registerCanvasPointerTool(canvas: HTMLElement, owns: (e: PointerEvent) => boolean): () => void {
  let tools = canvasPointerTools.get(canvas);
  if (!tools) canvasPointerTools.set(canvas, tools = new Set());
  tools.add(owns);
  return () => { tools.delete(owns); };
}
