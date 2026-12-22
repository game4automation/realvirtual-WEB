// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-778 review C7: the library loader sees the SAME view of `libraries[]`
 * on every path in main.ts — a still-listed bundled catalog URL reads as the
 * realvirtual library project from the very first `setProject` on, not only
 * after the first project-store notification.
 */
import { readMainBootSources, mainBootOrderProblems } from './helpers/main-boot-sources';
const mainBootSources = readMainBootSources();
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const main = mainBootSources.text;

describe('plan-778 review C7 — main.ts hands the loader the bundled-catalog view', () => {
  it('every libraryProjectLoader.setProject call gets withBundledCatalogAsLibraryProject(...) or a view made by it', () => {
    const calls = [...main.matchAll(/libraryProjectLoader\.setProject\(([^;]*)\);/g)].map((m) => m[1].trim());
    expect(calls.length).toBeGreaterThanOrEqual(3);
    const views = new Set([...main.matchAll(/const (\w+) = withBundledCatalogAsLibraryProject\(/g)].map((m) => m[1]));
    for (const arg of calls) {
      const ok = arg.startsWith('withBundledCatalogAsLibraryProject(') || views.has(arg);
      expect(ok, `setProject(${arg})`).toBe(true);
    }
  });
});

describe('plan-2535 9.8 — boot wires the app-wide online library policy', () => {
  it('the loader follows the policy live: subscribeOnlineLibraryAppWide → libraryProjectLoader.refreshAppWide()', () => {
    expect(main).toMatch(/subscribeOnlineLibraryAppWide\(\s*\(\)\s*=>\s*libraryProjectLoader\.refreshAppWide\(\)\s*\)/);
  });

  it('a model load starts the model demand over (F4)', () => {
    expect(main).toMatch(/getLibraryProjectLoader\(\)\?\.resetModelDemand\(\)/);
  });

  it('the production loader deps carry the policy and the usage gate', () => {
    const backends = readFileSync('src/core/library/library-project-backends.ts', 'utf8');
    expect(backends).toMatch(/appWideMode:\s*\(\)\s*=>\s*onlineLibraryAppWideMode\(\)/);
    expect(backends).toMatch(/whenUsageGranted:\s*\(\)\s*=>\s*whenUsageGranted\(\)/);
  });

  it('nothing in boot locates the online library eagerly', () => {
    expect(main).not.toMatch(/ensureLocated\(|ensureLibrarySource\(/);
  });
});
