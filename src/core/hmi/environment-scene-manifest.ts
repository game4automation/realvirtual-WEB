// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Reader of `public/environments/<id>/environment.json` (plan-792).
 *
 * Kept out of `environment-scenes.ts` on purpose: only the on-demand scene builder needs it,
 * so it must not sit on the startup path.
 */

import { environmentSceneUrl } from './environment-scenes';

/** Content of `public/environments/<id>/environment.json`. */
export interface EnvironmentSceneManifest {
  id: string;
  label: string;
  schemaVersion: 1;
  /** GLB file name inside the folder. */
  glb: string;
  /** Sky HDR file name inside the folder (equirect, linear); null keeps the viewer's default sky. */
  skyHdr: string | null;
  /** Height of the environment's floor in its own GLB, metres; the fixture is shifted so it lands on Y = 0. */
  floorY: number;
}

/** Validate an `environment.json` payload; null when it cannot be used. */
export function parseEnvironmentSceneManifest(raw: unknown, id: string): EnvironmentSceneManifest | null {
  const r = raw as Partial<EnvironmentSceneManifest> | null;
  const fileName = (v: unknown): v is string => typeof v === 'string' && /^[\w.-]+$/.test(v) && !v.includes('..');
  if (!r || typeof r !== 'object' || r.schemaVersion !== 1 || r.id !== id || !fileName(r.glb)) return null;
  const num = (v: unknown, def: number, lo: number, hi: number): number =>
    (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : def);
  return {
    id,
    label: typeof r.label === 'string' && r.label.trim() ? r.label.trim() : id,
    schemaVersion: 1,
    glb: r.glb,
    skyHdr: fileName(r.skyHdr) ? r.skyHdr : null,
    floorY: num(r.floorY, 0, -1000, 1000),
  };
}

/** Fetch and validate one environment's manifest; null when missing or invalid. */
export async function fetchEnvironmentSceneManifest(id: string): Promise<EnvironmentSceneManifest | null> {
  try {
    const r = await fetch(`${environmentSceneUrl(id)}environment.json`, { cache: 'no-store' });
    return r.ok ? parseEnvironmentSceneManifest(await r.json(), id) : null;
  } catch { return null; }
}
