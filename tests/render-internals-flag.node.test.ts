// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Render internals (inspector Mesh / Baked geometry sections, hierarchy
 * runtime/baked counters and the baked toggle) are developer data and stay off
 * unless the Dev Tools switch turns them on (nighttest 2026-11-08, Thomas:
 * "Chunk window 1..6 tex:<uuid>" in a user's inspector).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  RENDER_INTERNALS_LS_KEY,
  isRenderInternalsEnabled,
  setRenderInternalsEnabled,
  subscribeRenderInternals,
} from '../src/core/engine/rv-dev-load-flags';

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    key: (i: number) => [...m.keys()][i] ?? null,
    removeItem: (k: string) => { m.delete(k); },
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
  } as Storage;
}

describe('render internals switch', () => {
  const g = globalThis as { localStorage?: Storage };
  let saved: Storage | undefined;
  beforeEach(() => { saved = g.localStorage; g.localStorage = memoryStorage(); });
  afterEach(() => { g.localStorage = saved; });

  it('is off by default', () => {
    expect(isRenderInternalsEnabled()).toBe(false);
  });

  it('turns on only with the explicit value and notifies subscribers', () => {
    let calls = 0;
    const off = subscribeRenderInternals(() => { calls++; });
    setRenderInternalsEnabled(true);
    expect(g.localStorage!.getItem(RENDER_INTERNALS_LS_KEY)).toBe('1');
    expect(isRenderInternalsEnabled()).toBe(true);
    setRenderInternalsEnabled(false);
    expect(isRenderInternalsEnabled()).toBe(false);
    expect(calls).toBe(2);
    off();
    setRenderInternalsEnabled(true);
    expect(calls).toBe(2);
  });

  it('stays off when storage is unavailable', () => {
    g.localStorage = undefined;
    expect(isRenderInternalsEnabled()).toBe(false);
  });
});

describe('the user-facing panels gate their render internals on the switch', () => {
  const src = (p: string) => readFileSync(resolve(__dirname, '..', p), 'utf8');

  it('inspector: Mesh rows and Baked geometry only with the switch', () => {
    const s = src('src/core/hmi/rv-property-inspector.tsx');
    expect(s).toMatch(/useSyncExternalStore\(subscribeRenderInternals, isRenderInternalsEnabled/);
    expect(s).toMatch(/if \(!renderInternals\) return null;\s*\n\s*const entries = selectedNode \? collectNodeMeshInfo/);
    expect(s).toMatch(/renderInternals \? buildBakedGeometryVirtualComponent\(/);
  });

  it('hierarchy: baked chunks forced hidden, counters and baked toggle only with the switch', () => {
    const s = src('src/core/hmi/rv-hierarchy-browser.tsx');
    expect(s).toMatch(/const hideBaked = hideBakedPref \|\| !renderInternals;/);
    expect(s).toMatch(/\{renderInternals && counts\.runtimeHidden > 0/);
    expect(s).toMatch(/\{renderInternals && counts\.bakedHidden > 0/);
    expect(s).toMatch(/\{renderInternals && \(\s*<SearchRowToggle\s+label="Show baked geometry"/);
  });
});
