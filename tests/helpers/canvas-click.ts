// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

interface CanvasPointer {
  clientX: number;
  clientY: number;
}

function pointerOptions(pointer: CanvasPointer): PointerEventInit {
  return { ...pointer, pointerId: 1, pointerType: 'mouse', isPrimary: true,
    button: -1, buttons: 0, bubbles: true, cancelable: true, composed: true, view: window };
}

/** Enter through the canvas so its listeners and window hover listeners both run. */
export function dispatchCanvasHover(canvas: HTMLCanvasElement, pointer: CanvasPointer): void {
  canvas.dispatchEvent(new PointerEvent('pointermove', pointerOptions(pointer)));
}

/** Playwright's hover + left click event order, without a shared-browser CDP action.
 * Client coordinates are already relative to this test document. Target the canvas,
 * as elementFromPoint does in these rigs; do not call picking/selection directly.
 * Keep release and click in one task so the marker claim also covers late consumers.
 * These untrusted events exercise listeners, not browser default actions.
 */
export function dispatchCanvasClick(canvas: HTMLCanvasElement, pointer: CanvasPointer): void {
  const options = pointerOptions(pointer);
  dispatchCanvasHover(canvas, pointer);
  canvas.dispatchEvent(new PointerEvent('pointerdown', { ...options, button: 0, buttons: 1 }));
  canvas.dispatchEvent(new MouseEvent('mousedown', { ...options, button: 0, buttons: 1, detail: 1 }));
  canvas.dispatchEvent(new PointerEvent('pointerup', { ...options, button: 0 }));
  canvas.dispatchEvent(new MouseEvent('mouseup', { ...options, button: 0, detail: 1 }));
  canvas.dispatchEvent(new PointerEvent('click', { ...options, button: 0, detail: 1 }));
}
