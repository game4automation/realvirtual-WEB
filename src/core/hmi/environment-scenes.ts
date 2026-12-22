// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Environment scenes (plan-792) — the list of buildings a model can stand in.
 *
 * An environment scene is DATA: a folder `public/environments/<id>/` with an
 * `environment.json`, a GLB drawn as a scene fixture and a sky HDR rendered
 * inside it. `public/environments/index.json` lists `{ id, label }`, so the
 * Visual tab and the command `view.environment` know the choices without
 * requesting a single file of an environment nobody selected.
 *
 * This module holds no Three.js: it is the list of choices; the manifest reader
 * (`environment-scene-manifest.ts`) is loaded with the scene builder. The
 * scene itself is built by the on-demand feature `environment-scene`
 * (`src/features/environment-scene.body.ts`). The selected id lives in
 * `VisualSettings.environment`.
 */

import type { RVViewer } from '../rv-viewer';
import {
  ENVIRONMENT_NONE, loadVisualSettings, normalizeEnvironmentId, saveVisualSettings,
} from './visual-settings-store';

/** One row of `public/environments/index.json`. */
export interface EnvironmentSceneEntry {
  id: string;
  label: string;
}

/** Feature id and trigger of the on-demand scene builder — one spelling for every caller. */
export const ENVIRONMENT_SCENE_FEATURE = 'environment-scene';
export const ENVIRONMENT_SCENE_TRIGGER = 'command:view.environment';

let _entries: EnvironmentSceneEntry[] = [];
let _loading: Promise<void> | null = null;
const _listeners = new Set<() => void>();

const baseUrl = (): string => `${import.meta.env.BASE_URL ?? '/'}environments/`;

/** Folder URL of one environment, with trailing slash. */
export function environmentSceneUrl(id: string): string {
  return `${baseUrl()}${encodeURIComponent(id)}/`;
}

/** The environments this deployment ships; empty until {@link loadEnvironmentScenes} resolved. */
export function listEnvironmentScenes(): readonly EnvironmentSceneEntry[] {
  return _entries;
}

/** Notified once the list is loaded (the Visual tab's dropdown re-reads it). */
export function subscribeEnvironmentScenes(cb: () => void): () => void {
  _listeners.add(cb);
  return () => { _listeners.delete(cb); };
}

/** Pick the valid rows of an `index.json` payload; anything malformed is skipped. */
export function parseEnvironmentSceneIndex(raw: unknown): EnvironmentSceneEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: EnvironmentSceneEntry[] = [];
  for (const row of raw) {
    const r = row as Partial<EnvironmentSceneEntry> | null;
    const id = normalizeEnvironmentId(r?.id);
    if (id === ENVIRONMENT_NONE || out.some((e) => e.id === id)) continue;
    out.push({ id, label: typeof r?.label === 'string' && r.label.trim() ? r.label.trim() : id });
  }
  return out;
}

/** Fetch `index.json` once. A missing file (404) means "no environments" — never an error. */
export function loadEnvironmentScenes(): Promise<void> {
  _loading ??= (async () => {
    try {
      const r = await fetch(`${baseUrl()}index.json`, { cache: 'no-store' });
      if (r.ok) _entries = parseEnvironmentSceneIndex(await r.json());
    } catch { /* no environments folder — fine */ }
    for (const l of _listeners) l();
  })();
  return _loading;
}

/** `id must be one of none|<ids>` — built from the list the command resolves against. */
export function environmentInvalidReason(): string {
  return `id must be one of ${[ENVIRONMENT_NONE, ..._entries.map((e) => e.id)].join('|')}`;
}

/** True for `'none'` and for every id of the loaded list. */
export function isKnownEnvironment(id: unknown): id is string {
  return id === ENVIRONMENT_NONE || (typeof id === 'string' && _entries.some((e) => e.id === id));
}

/**
 * Select an environment: persist it and make sure the scene builder runs.
 * THE one write path behind `view.environment`; a preset reaches the same
 * builder through `applyVisualSettings`. The active builder reacts to the
 * persisted change itself (`subscribeVisualSettings`).
 */
export function setEnvironmentScene(viewer: RVViewer, id: string): void {
  const settings = loadVisualSettings();
  settings.environment = normalizeEnvironmentId(id);
  saveVisualSettings(settings);
  viewer.sceneVisuals.syncEnvironmentScene(settings.environment);
}

/** Test seam: replace the list without a fetch. */
export function _setEnvironmentScenesForTest(entries: EnvironmentSceneEntry[] | null): void {
  _entries = entries ?? [];
  _loading = entries ? Promise.resolve() : null;
}
