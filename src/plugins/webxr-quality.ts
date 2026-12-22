// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * webxr-quality — render cost of an immersive VR session (Meta Quest 3).
 *
 * Three levers, all scoped to the VR session:
 * - **XR framebuffer scale** (default {@link VR_FRAMEBUFFER_SCALE_DEFAULT},
 *   `?xrScale=<n>` overrides). three reads it only inside `xr.setSession()`,
 *   so it is set before any session can start (VRButton may start one itself
 *   through `navigator.xr.offerSession`).
 * - **Fixed foveation** {@link VR_FOVEATION} (maximum). three stores the value
 *   and applies it to the projection layer inside `setSession()`.
 * - **The "Fast" visual preset** for the session only ({@link VRQualityOverride}):
 *   applied to the viewer without saving, so the user's stored visual settings
 *   never change, and re-applied from the store when the session ends.
 *
 * Only reached through the lazily loaded webxr feature body; never import this
 * from the boot path.
 */

import type { VisualSettings } from '../core/hmi/visual-settings-store';
import { loadVisualSettings } from '../core/hmi/visual-settings-store';
import { mergePresetOverBase, presetsForSource, type VisualPreset } from '../core/hmi/visual-presets';
import { FAST_PRESET_NAME } from '../core/hmi/auto-quality';

/** XR framebuffer scale for VR sessions (1 = the headset's recommended size). */
export const VR_FRAMEBUFFER_SCALE_DEFAULT = 0.8;
/** Lower / upper bound for `?xrScale=`. */
export const VR_FRAMEBUFFER_SCALE_MIN = 0.25;
export const VR_FRAMEBUFFER_SCALE_MAX = 2;
/** URL parameter that overrides {@link VR_FRAMEBUFFER_SCALE_DEFAULT}. */
export const XR_SCALE_URL_PARAM = 'xrScale';
/** Fixed foveation for VR: 0 = off, 1 = maximum (edges at lower resolution). */
export const VR_FOVEATION = 1;

/** The VR framebuffer scale for a page query string: `?xrScale=<n>` clamped to
 *  [MIN, MAX]; missing, non-numeric or non-positive values give the default. */
export function resolveVRFramebufferScale(search: string): number {
  let raw: string | null = null;
  try { raw = new URLSearchParams(search).get(XR_SCALE_URL_PARAM); } catch { raw = null; }
  if (raw === null || raw.trim() === '') return VR_FRAMEBUFFER_SCALE_DEFAULT;
  const v = Number(raw);
  if (!Number.isFinite(v) || v <= 0) return VR_FRAMEBUFFER_SCALE_DEFAULT;
  return Math.min(VR_FRAMEBUFFER_SCALE_MAX, Math.max(VR_FRAMEBUFFER_SCALE_MIN, v));
}

/** The part of three's `WebXRManager` this module drives. */
export interface XRFramebufferTarget {
  readonly isPresenting: boolean;
  setFramebufferScaleFactor?(value: number): void;
  setFoveation?(value: number): void;
}

/** Set scale and foveation for the next VR session. Returns the scale, or null
 *  while a session presents (three cannot change the framebuffer then) or when
 *  the XR manager lacks the setter. Never throws: a tuning step must not break
 *  XR setup. */
export function configureVRFramebuffer(
  xr: XRFramebufferTarget,
  search: string = typeof location !== 'undefined' ? location.search : '',
): number | null {
  if (xr.isPresenting || typeof xr.setFramebufferScaleFactor !== 'function') return null;
  const scale = resolveVRFramebufferScale(search);
  try {
    xr.setFramebufferScaleFactor(scale);
    if (typeof xr.setFoveation === 'function') xr.setFoveation(VR_FOVEATION);
  } catch (e) {
    console.warn('[WebXR] VR framebuffer setup failed:', e);
    return null;
  }
  return scale;
}

/** The viewer surface the override applies settings through. */
export interface VisualSettingsTarget {
  applyVisualSettings(settings: VisualSettings): void;
}

/**
 * Applies the shipped "Fast" preset for the duration of a VR session without
 * persisting it, and restores the stored settings afterwards. `antialias` and
 * `maxDpr` stay as stored: antialias is a renderer constructor parameter and
 * the DPR has no effect while the XR layer sets the size.
 */
export class VRQualityOverride {
  private _active = false;

  constructor(
    private readonly presets: () => readonly VisualPreset[] = () => presetsForSource('shipped'),
  ) {}

  /** True between a successful {@link enter} and {@link exit}. */
  get active(): boolean { return this._active; }

  /** Apply "Fast" transiently. Idempotent; false when the preset is missing or
   *  the apply failed (the session then simply keeps the current look). */
  enter(target: VisualSettingsTarget): boolean {
    if (this._active) return true;
    const fast = this.presets().find((p) => p.name === FAST_PRESET_NAME);
    if (!fast) return false;
    try {
      const stored = loadVisualSettings();
      const merged = mergePresetOverBase(stored, fast);
      target.applyVisualSettings({ ...merged, antialias: stored.antialias, maxDpr: stored.maxDpr });
    } catch (e) {
      console.warn('[WebXR] Fast preset for VR failed:', e);
      return false;
    }
    this._active = true;
    return true;
  }

  /** Re-apply the stored settings if {@link enter} applied "Fast". */
  exit(target: VisualSettingsTarget): void {
    if (!this._active) return;
    this._active = false;
    try {
      target.applyVisualSettings(loadVisualSettings());
    } catch (e) {
      console.warn('[WebXR] Restoring visual settings after VR failed:', e);
    }
  }
}
