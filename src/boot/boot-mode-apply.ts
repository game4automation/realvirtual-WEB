// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Entering the boot mode without a mode-less screen (release fix 6.11.0, 10.12.2026).
 *
 * Two holes closed here:
 *  1. While the boot mode's on-demand feature loads (the Editor, ~2 MB), the loading
 *     overlay was already gone and the HMI not yet mounted: about a second with no
 *     bars at all. The overlay now covers exactly that wait ("Opening Editor…").
 *  2. A boot switch that does not take (refused terms, a refusing enter guard, a lost
 *     deferred switch) left `activeMode` null for good - a page without any UI.
 *     After the boot switch the workspace always has a mode: the restriction's
 *     fallback (the open document's default), else HMI, else Viewer.
 *
 * A kiosk lock stays a lock (the caller keeps its retry for a locked target).
 */

export interface BootModeHost {
  readonly modes: {
    readonly activeMode: string | null;
    readonly lockedMode: string | null;
    has(id: string): boolean;
    isAllowed?(id: string): boolean;
    restrictedFallback?(): string | null;
    /** The real ModeManager; doubles without it fall back to `setMode`. */
    switchMode?(id: string, context?: { entryAdmission?: boolean }): boolean | Promise<boolean>;
    setMode?(id: string, context?: { entryAdmission?: boolean }): void;
  };
  readonly features: {
    /** Absent on doubles: then the feature counts as ready (no overlay). */
    isModeReady?(id: string): boolean;
    ensureForMode(id: string): Promise<unknown>;
  };
  /** Shows the loading overlay for a mode wait; answers its release. Default: the DOM loading overlay. */
  showModeOverlay?(label: string): () => void;
}

function isReady(host: BootModeHost, id: string): boolean {
  return typeof host.features.isModeReady === 'function' ? host.features.isModeReady(id) : true;
}

/** Switches through `switchMode` (answers the result), else through `setMode` (doubles). */
function switchTo(host: BootModeHost, id: string, entryAdmission: boolean): boolean | Promise<boolean> {
  const modes = host.modes;
  if (typeof modes.switchMode === 'function') return modes.switchMode(id, { entryAdmission });
  modes.setMode?.(id, { entryAdmission });
  return modes.activeMode === id;
}

const MODE_LABELS: Record<string, string> = { editor: 'Editor', planner: 'Planner', des: 'DES', commissioning: 'Commissioning' };

/** Loads the target mode's feature under the loading overlay. Answers false when the feature failed to load. */
export async function loadBootModeFeature(host: BootModeHost, target: string): Promise<boolean> {
  const release = isReady(host, target)
    ? null
    : (host.showModeOverlay ?? showLoadingModeOverlay)(MODE_LABELS[target] ?? target);
  try {
    await host.features.ensureForMode(target);
    return true;
  } catch (e) {
    // The loader already put up the Problems entry with a retry.
    console.error(`[main] boot mode '${target}' could not be loaded — booting into the fallback mode`, e);
    return false;
  } finally {
    release?.();
  }
}

/**
 * Enters `target`; when that does not take, the fallback mode. Never leaves an
 * unlocked workspace without a mode. A deferred switch is followed up when it settles.
 */
export function enterBootMode(host: BootModeHost, target: string, entryAdmission: boolean): void {
  let answer: boolean | Promise<boolean>;
  try {
    answer = switchTo(host, target, entryAdmission);
  } catch (e) {
    console.error(`[main] boot mode '${target}' threw on entry`, e);
    answer = false;
  }
  if (answer instanceof Promise) {
    void answer.catch(() => false).then(() => { void enterFallbackMode(host); });
  } else {
    void enterFallbackMode(host);
  }
}

/**
 * When no mode is active and the workspace is not locked: the restriction's fallback,
 * else `hmi`, else `viewer`. Answers the active mode afterwards (null when none took).
 */
export async function enterFallbackMode(host: BootModeHost): Promise<string | null> {
  const modes = host.modes;
  // Doubles without an `activeMode` (undefined) are left alone.
  if (modes.activeMode !== null || modes.lockedMode !== null) return modes.activeMode ?? null;
  const candidates = [modes.restrictedFallback?.() ?? null, 'hmi', 'viewer'];
  const tried = new Set<string>();
  for (const id of candidates) {
    if (!id || tried.has(id) || !modes.has(id) || (modes.isAllowed && !modes.isAllowed(id))) continue;
    tried.add(id);
    if (modes.activeMode !== null) break;
    try {
      if (!isReady(host, id)) await host.features.ensureForMode(id);
      const ok = await Promise.resolve(switchTo(host, id, false));
      if (ok && modes.activeMode !== null) break;
    } catch (e) {
      console.error(`[main] fallback mode '${id}' could not be entered`, e);
    }
  }
  if (modes.activeMode === null) console.error('[main] no workspace mode could be entered after boot');
  else console.warn(`[main] boot mode did not take — workspace is in '${modes.activeMode}'`);
  return modes.activeMode;
}

/**
 * The loading overlay for the boot mode wait ("Opening Editor…"), shown again after the
 * model load hid it and before the HMI mounts. Shares main.ts's overlay generation
 * (`data-gen`), so an earlier hide's fade timer cannot hide it. A load still on screen
 * (e.g. the deferred demo load) owns the overlay: then nothing happens. Answers the release.
 */
export function showLoadingModeOverlay(label: string): () => void {
  const overlay = document.getElementById('loading-overlay');
  if (!overlay || (!overlay.classList.contains('hidden') && !overlay.classList.contains('fade-out'))) return () => {};
  const gen = overlay.dataset.gen = String(+(overlay.dataset.gen ?? 0) + 1);
  const text = (id: string, value: string) => { const el = document.getElementById(id); if (el) el.textContent = value; };
  text('loading-label', 'Opening ');
  text('loading-model-name', `${label}…`);
  text('loading-progress-pct', '');
  overlay.classList.remove('fade-out', 'hidden');
  return () => {
    if (overlay.dataset.gen !== gen) return;
    overlay.classList.add('fade-out');
    setTimeout(() => {
      if (overlay.dataset.gen !== gen || !document.getElementById('loading-error')?.classList.contains('hidden')) return;
      overlay.classList.add('hidden');
      overlay.classList.remove('fade-out');
    }, 600);
  };
}
