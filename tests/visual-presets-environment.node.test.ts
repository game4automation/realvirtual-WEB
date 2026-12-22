// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-792 — the `environment` field of the visual settings and how presets treat it.
 *
 * The rule that can break silently: a preset written before the field existed (Default, Fast,
 * Sketch, Studio) must switch the environment scene OFF. With the generic "omitted = unconstrained"
 * rule the hall would stay around the model while the dropdown says "Default".
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  ENVIRONMENT_NONE, getDefaultVisualSettings, loadVisualSettings, normalizeEnvironmentId, saveVisualSettings,
} from '../src/core/hmi/visual-settings-store';
import {
  VISUAL_PRESET_FIELDS, captureCurrentPreset, matchPreset, mergePresetOverBase, type VisualPreset,
} from '../src/core/hmi/visual-presets';
import { parseEnvironmentSceneIndex } from '../src/core/hmi/environment-scenes';
import { parseEnvironmentSceneManifest } from '../src/core/hmi/environment-scene-manifest';

function installLocalStorage(): void {
  const map = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => { map.clear(); },
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  });
}

/** A preset as an older file would hold it: every field of today except `environment`. */
function legacyPreset(name: string): VisualPreset {
  const p = captureCurrentPreset(name);
  delete (p.settings as Record<string, unknown>).environment;
  return p;
}

describe('visual settings: environment', () => {
  beforeEach(() => installLocalStorage());
  afterEach(() => vi.unstubAllGlobals());

  it('defaults to none and is a preset field', () => {
    expect(getDefaultVisualSettings().environment).toBe(ENVIRONMENT_NONE);
    expect(VISUAL_PRESET_FIELDS).toContain('environment');
  });

  it('accepts folder-name ids only', () => {
    expect(normalizeEnvironmentId('factory-hall')).toBe('factory-hall');
    for (const bad of [undefined, null, 7, '', '../secret', 'a/b', 'Factory Hall', '-x', 'x'.repeat(65)]) {
      expect(normalizeEnvironmentId(bad)).toBe(ENVIRONMENT_NONE);
    }
  });

  it('round-trips through the store and drops a malformed stored value', () => {
    const s = loadVisualSettings();
    s.environment = 'factory-hall';
    saveVisualSettings(s);
    expect(loadVisualSettings().environment).toBe('factory-hall');

    const key = [...Array(localStorage.length).keys()].map((i) => localStorage.key(i)!)
      .find((k) => (localStorage.getItem(k) ?? '').includes('"environment"'))!;
    const blob = JSON.parse(localStorage.getItem(key)!);
    blob.environment = '../../etc';
    localStorage.setItem(key, JSON.stringify(blob));
    expect(loadVisualSettings().environment).toBe(ENVIRONMENT_NONE);
    delete blob.environment;
    localStorage.setItem(key, JSON.stringify(blob));
    expect(loadVisualSettings().environment).toBe(ENVIRONMENT_NONE);
  });

  it('a preset that omits environment switches it off; one that names it switches it on', () => {
    const base = { ...getDefaultVisualSettings(), environment: 'factory-hall' };
    expect(mergePresetOverBase(base, legacyPreset('Default')).environment).toBe(ENVIRONMENT_NONE);

    const hall = legacyPreset('Factory Hall');
    (hall.settings as Record<string, unknown>).environment = 'factory-hall';
    expect(mergePresetOverBase(getDefaultVisualSettings(), hall).environment).toBe('factory-hall');
  });

  it('matchPreset: a legacy preset does not match while an environment is on', () => {
    const legacy = legacyPreset('Default');
    const hall = legacyPreset('Factory Hall');
    (hall.settings as Record<string, unknown>).environment = 'factory-hall';
    const live = { ...loadVisualSettings(), environment: 'factory-hall' };
    expect(matchPreset([legacy], live)).toBeNull();
    expect(matchPreset([legacy, hall], live)).toBe('Factory Hall');
    expect(matchPreset([hall, legacy], { ...live, environment: ENVIRONMENT_NONE })).toBe('Default');
  });
});

describe('environment scene manifests', () => {
  it('index: keeps valid rows, skips malformed and duplicate ones, falls back to the id as label', () => {
    expect(parseEnvironmentSceneIndex([
      { id: 'factory-hall', label: 'Factory Hall' }, { id: 'factory-hall', label: 'again' },
      { id: '../x', label: 'bad' }, 'factory', null, { id: 'plain' },
    ])).toEqual([{ id: 'factory-hall', label: 'Factory Hall' }, { id: 'plain', label: 'plain' }]);
    expect(parseEnvironmentSceneIndex({})).toEqual([]);
  });

  it('manifest: needs schemaVersion 1, the matching id and a plain GLB file name', () => {
    const ok = { id: 'factory-hall', label: 'Factory Hall', schemaVersion: 1, glb: 'hall.glb', skyHdr: 'sky.hdr', floorY: 0 };
    expect(parseEnvironmentSceneManifest(ok, 'factory-hall')).toEqual(ok);
    expect(parseEnvironmentSceneManifest({ ...ok, skyHdr: '../sky.hdr', floorY: 'x' }, 'factory-hall'))
      .toEqual({ ...ok, skyHdr: null, floorY: 0 });
    expect(parseEnvironmentSceneManifest(ok, 'other')).toBeNull();
    expect(parseEnvironmentSceneManifest({ ...ok, schemaVersion: 2 }, 'factory-hall')).toBeNull();
    expect(parseEnvironmentSceneManifest({ ...ok, glb: 'https://x/hall.glb' }, 'factory-hall')).toBeNull();
    expect(parseEnvironmentSceneManifest(null, 'factory-hall')).toBeNull();
  });

  it('the shipped index and manifest are valid and agree', async () => {
    const { readFileSync } = await import('node:fs');
    const read = (p: string): unknown => JSON.parse(readFileSync(new URL(`../public/environments/${p}`, import.meta.url), 'utf8'));
    const index = parseEnvironmentSceneIndex(read('index.json'));
    expect(index.length).toBeGreaterThan(0);
    for (const entry of index) {
      const manifest = parseEnvironmentSceneManifest(read(`${entry.id}/environment.json`), entry.id);
      expect(manifest, entry.id).not.toBeNull();
      expect(manifest!.label).toBe(entry.label);
    }
  });
});
