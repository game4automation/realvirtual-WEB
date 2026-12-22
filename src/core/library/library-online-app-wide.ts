// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * library-online-app-wide — the policy behind the app-wide online library
 * (plan-2535 F1/F7/F8).
 *
 * The realvirtual Online Library (`prj_realvirtual_hosted_library`) is offered
 * in EVERY project as an implicit, lazy, read-only library node, without a
 * `libraries[]` entry and without any `project.json` write. Two switches decide
 * how far that goes:
 *
 * | release gate | user setting | mode | loader |
 * |---|---|---|---|
 * | not released | — | `off` | no implicit node (exactly the pre-2535 behaviour) |
 * | released | off | `resolver-only` | implicit node, hidden + not placeable: placed parts keep resolving |
 * | released | on (default) | `offered` | implicit node, placeable and browsable |
 *
 * The setting is per browser (localStorage), not per document. Settings ▸
 * Model ▸ Libraries (plan-2535 Phase 2) reads and writes it through
 * {@link getOnlineLibraryAppWideSetting} / {@link setOnlineLibraryAppWideSetting};
 * the loader follows it live through {@link subscribeOnlineLibraryAppWide}.
 *
 * Kept tiny on purpose: it sits in the eager boot graph (tier-boundary rule 7),
 * so it imports only the gate and the storage helpers.
 */

import { isReleased } from '../rv-release-gate';
import { readLocalStorage, writeLocalStorage } from '../rv-safe-storage';
import { ONLINE_LIBRARY_APP_WIDE_KEY } from '../hmi/rv-storage-keys';

/** Release gate of the feature (plan-2527 mechanism, stage `development`). */
export const ONLINE_LIBRARY_APP_WIDE_GATE = 'library.online-app-wide';

export { ONLINE_LIBRARY_APP_WIDE_KEY };

/** How the implicit online library node behaves — see the file header. */
export type OnlineLibraryAppWideMode = 'off' | 'resolver-only' | 'offered';

const listeners = new Set<() => void>();

/** True when the release gate of the feature is released for this build. */
export function isOnlineLibraryAppWideReleased(): boolean {
  return isReleased(ONLINE_LIBRARY_APP_WIDE_GATE);
}

/** The user setting "Online library in every project" — default ON (absent / unreadable storage = on). */
export function getOnlineLibraryAppWideSetting(): boolean {
  return readLocalStorage(ONLINE_LIBRARY_APP_WIDE_KEY) !== '0';
}

/** Store the user setting and notify the followers (the loader rebuilds live, F7). */
export function setOnlineLibraryAppWideSetting(on: boolean): void {
  if (getOnlineLibraryAppWideSetting() === on) return;
  writeLocalStorage(ONLINE_LIBRARY_APP_WIDE_KEY, on ? '1' : '0');
  notifyOnlineLibraryAppWideChanged();
}

/** Gate released AND user setting on: the online library is offered in every project. */
export function isOnlineLibraryAppWideActive(): boolean {
  return isOnlineLibraryAppWideReleased() && getOnlineLibraryAppWideSetting();
}

/** The current mode (gate + setting). */
export function onlineLibraryAppWideMode(): OnlineLibraryAppWideMode {
  if (!isOnlineLibraryAppWideReleased()) return 'off';
  return getOnlineLibraryAppWideSetting() ? 'offered' : 'resolver-only';
}

/** Follow mode changes (setting toggled; tests that flip the gate call {@link notifyOnlineLibraryAppWideChanged}). */
export function subscribeOnlineLibraryAppWide(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Tell the followers that the mode may have changed. */
export function notifyOnlineLibraryAppWideChanged(): void {
  for (const l of [...listeners]) {
    try { l(); } catch (e) { console.warn('[online-library] listener failed:', e); }
  }
}
