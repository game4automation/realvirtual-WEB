// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The lazy body of a zoomable floating window (`FloatingPanel` `zoomable`):
 * the drag maths of the proportional resize, the viewport cap, the reset
 * handling and the content measure. `FloatingPanel` loads it with `import()`
 * when a zoomable window mounts (see `useZoomBody`), so a viewer without an
 * operator panel never fetches it and every other window never touches it.
 * What must exist at first render (the factor read from storage, the CSS
 * zoom of the content) stays in `panel-zoom.ts` and `FloatingPanel`.
 *
 * `FloatingPanel` rules: a zoomable window (desktop, content-high) scales its
 * content with its width. `LS_ZOOM_PREFIX` (store) is the key prefix of the
 * remembered factor, `loadPanelZoom` its read (null: none, corrupt, storage
 * unavailable). The window lifts (`liftedY`) and measures (`observeContent`) as
 * documented there.
 *
 * The body arrives after the first render: until then the chosen factor is
 * applied as stored (no flash at 1x) and the handles are not offered; they
 * appear with the body, so the first drag already works. Proportional resize
 * (`ResizeScaleOptions`): the content scales with the width, so the window keeps
 * its aspect ratio; `useResize` only hands the gesture over.
 */

import { clientToCSS } from './panel-anchor-store';
import { LS_ZOOM_PREFIX } from './floating-panel-store';
import { removeLocalStorage, writeLocalStorage } from '../rv-safe-storage';
import { clampZoom } from './panel-zoom';
import type { ResizeScaleOptions } from './FloatingPanel';

/**
 * The zoom range and the natural width of a zoomable window (`FloatingPanel`
 * `zoomable`).
 *
 * Zoom instead of resize: the user drags the window larger or smaller and the
 * CONTENT scales with its width (CSS `zoom`), aspect ratio kept - no wrapping,
 * vertical scrolling only with `heightCap: 'scroll'`. Needs `autoHeight`.
 * Offers the bottom corners and the side edges (the top stays where it is); a double-click on a handle resets to
 * zoom 1. The factor is remembered per `panelId` in `rv-panel-zoom:<id>`.
 * Not offered in the mobile layout. Mutually exclusive with `resizable`
 * (a window that resizes freely keeps its own handles).
 *
 * Layout: under the content sits an empty strip (`ZOOM_GRIP_FRAME`, 6 px) so the
 * bottom-right grip (`ZOOM_GRIP_HIT`, 14 px: plate padding plus strip) never
 * covers a control.
 */
export interface ZoomSpec {
  /** Natural window width in CSS px - the width at zoom 1. */
  base: number;
  /** Smallest factor (text stays readable). */
  min: number;
  /** Largest factor (before the viewport cap). */
  max: number;
  /** Height policy: 'fit' (default) caps zoom to fit; 'scroll' caps only by width and max. */
  heightCap?: 'fit' | 'scroll';
}

/** What the window measured of its own content (CSS px, at zoom 1). */
export interface ZoomMeasure {
  /** Height of the scaled content at zoom 1. 0 = not measured yet. */
  naturalH: number;
  /** Height of the unscaled chrome (title bar, border, bottom grip frame). */
  chromeH: number;
}

/** The window's live zoom state, handed over by `FloatingPanel` on every render. */
export interface ZoomLive {
  spec: ZoomSpec | undefined;
  measure: ZoomMeasure;
  /** The current viewport cap of the factor (see {@link zoomCap}). */
  cap: number;
  /** The factor actually applied. */
  zoom: number;
}

/** Two taps of one finger within this many ms, closer than 24 px, are a double-tap. */
const DOUBLE_TAP_MS = 400;

/**
 * The largest factor that still fits the viewport: the window must fit the
 * width (minus minX, default 8, and an 8 px right gutter) and, by default, the measured height without
 * scrolling. With `heightCap: 'scroll'`, height does not limit zoom; the
 * window height stays within the viewport and content scrolls below the title.
 * Never below 1, so a small viewport cannot force the window below its
 * natural size - it can only refuse to grow.
 */
export function zoomCap(
  spec: ZoomSpec,
  viewport: { w: number; h: number },
  maxWindowH: number,
  measure: ZoomMeasure,
  minX = 8,
): number {
  const byWidth = (viewport.w - minX - 8) / spec.base;
  const byHeight = spec.heightCap !== 'scroll' && measure.naturalH > 0 ? (maxWindowH - measure.chromeH) / measure.naturalH : Infinity;
  return Math.max(1, Math.min(spec.max, byWidth, byHeight));
}

/**
 * The factor actually applied: the chosen one, limited by the viewport cap
 * when it is above 1. A chosen factor at or below 1 is never changed by the
 * viewport - it only follows the user's choice. Grows back when the browser
 * window grows again (the choice itself is not overwritten).
 */
export function effectiveZoom(chosen: number, spec: ZoomSpec, cap: number): number {
  const z = clampZoom(chosen, spec);
  return z <= 1 ? z : Math.max(1, Math.min(z, cap));
}

/** What the proportional resize needs from its window. */
export interface ZoomScaleContext {
  live: () => ZoomLive;
  /** Sets the chosen factor (window state). */
  setChoice: (z: number) => void;
  panelId: string;
}

/** Remembers the zoom factor; factor 1 removes the entry (the default needs no storage). */
function saveZoom(panelId: string, zoom: number): void {
  try {
    if (zoom === 1) removeLocalStorage(LS_ZOOM_PREFIX + panelId);
    else writeLocalStorage(LS_ZOOM_PREFIX + panelId, String(Math.round(zoom * 1000) / 1000));
  } catch { /* unavailable */ }
}

/**
 * Proportional resize: the dragged width is the larger of the horizontal and
 * the (aspect-converted) vertical movement, clamped to `[minW, base * cap]`
 * (and, for a west drag, to the left bound); the content height follows the width.
 * In scroll mode the window height is capped and the content scrolls.
 * The factor is chosen while dragging and saved when the gesture ends. A
 * double-click, or a double-tap with a finger or pen, resets.
 */
export function createScale(ctx: ZoomScaleContext): ResizeScaleOptions {
  let lastTap = { t: -Infinity, x: 0, y: 0 };
  let chosen = 1;
  const reset = () => { chosen = 1; ctx.setChoice(1); saveZoom(ctx.panelId, 1); };
  return {
    resolve(dir, dx, dy, s, minW) {
      const { spec, measure, cap } = ctx.live();
      const aspect = spec && measure.naturalH > 0 ? spec.base / measure.naturalH : 1;
      const west = dir.includes('w');
      const dH = dir.includes('s') ? dy * aspect : 0;
      const dW = west ? -dx : dx;
      const d = Math.abs(dH) > Math.abs(dW) ? dH : dW;
      const right = s.x + s.w;
      const maxW = spec ? spec.base * cap : Infinity;
      const limit = west ? Math.min(maxW, right - s.minX) : maxW;
      const w = Math.max(minW, Math.min(limit, s.w + d));
      if (spec) { chosen = clampZoom(w / spec.base, spec); ctx.setChoice(chosen); }
      return { w, h: s.h * (w / s.w), x: west ? right - w : s.x };
    },
    onGestureEnd(e, moved) {
      if (moved) { saveZoom(ctx.panelId, chosen); return; }
      if (e.pointerType === 'mouse') return;
      if (e.timeStamp - lastTap.t < DOUBLE_TAP_MS && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 24) {
        lastTap = { t: -Infinity, x: 0, y: 0 };
        reset();
      } else {
        lastTap = { t: e.timeStamp, x: e.clientX, y: e.clientY };
      }
    },
    onDoubleClick: reset,
  };
}

/**
 * A zoomed window grows with its content, so (as on mobile) it is lifted until
 * its bottom edge, and with it the grip, stays on screen. Not stored: moving the
 * window down again gives the old position back. The height is predicted from
 * the measure, because the DOM still shows the previous zoom in this render.
 */
export function liftedY(
  y: number, viewportH: number, measure: ZoomMeasure, zoom: number, maxH: number, bottomMargin: number,
): number {
  const h = measure.chromeH + measure.naturalH * zoom;
  return Math.max(8, Math.min(y, viewportH - Math.min(h, maxH) - bottomMargin));
}

/**
 * Measures the scaled content at zoom 1 (its natural height, and the chrome
 * around it) now and whenever it changes - the aspect of a corner drag and the
 * height cap. Returns the cleanup.
 */
export function observeContent(
  box: HTMLElement,
  titleBar: HTMLElement | null,
  gripFrame: number,
  getZoom: () => number,
  onMeasure: (update: (prev: ZoomMeasure) => ZoomMeasure) => void,
): () => void {
  const measure = () => {
    const boxH = clientToCSS(box.getBoundingClientRect().height);
    const naturalH = boxH / getZoom();
    const titleH = titleBar ? clientToCSS(titleBar.getBoundingClientRect().height) : 30;
    const chromeH = titleH + 2 + gripFrame;
    onMeasure((prev) => (Math.abs(prev.naturalH - naturalH) < 1.5 && Math.abs(prev.chromeH - chromeH) < 1.5
      ? prev : { naturalH, chromeH }));
  };
  measure();
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
  observer?.observe(box);
  return () => observer?.disconnect();
}
