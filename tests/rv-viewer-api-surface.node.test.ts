// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2364 F1 — `RVViewer` keeps exactly its public surface while its implementation moves.
 *
 * The split of `rv-viewer.ts` turns public methods into one-line delegations to internal
 * controllers. 412 files import the viewer's types and none of them may notice. This test reads
 * the surface from the TypeScript checker (`scripts/lib/rv-viewer-api-surface.mjs`): every export
 * of the module and every non-private member of the class, instance and static side, with its
 * resolved type. A member that disappears, appears, changes its signature, loses `readonly`,
 * turns from an accessor into a field or degrades to `any` fails here.
 *
 * It builds one TypeScript program for the viewer module, which takes a while — hence the long
 * timeout. When the API is meant to change: `node scripts/rv-viewer-api-surface.mjs --write`,
 * and name the change in the commit.
 * plan-2410 intentionally adds ViewerEvents.socket-swap-completed and its typed
 * emit/on/once keys; the pinned surface is regenerated for that addition.
 * plan-2561 intentionally adds ViewerEvents.component-config-reapplied and its typed emit/on/once keys.
 * plan-789 (multiuser v2 port, ac3e98282) intentionally adds `readonly followerMode: FollowerMode`.
 * plan-791 (94b19a86a) intentionally adds `get simulatesPreplacedMUs(): boolean`, the read side of
 * `PlacementHost` (rv-placement-integrate.ts): false in an authoring document, where a placement's
 * authored MUs are shown but never simulated.
 * plan-2812 P1 (dbdcfa491) intentionally adds `loadModel` option `referenceSource`, the exclusive
 * open-bound reference source the share boot passes in (rv-reference-source.ts).
 */

import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { readViewerApiSurface, type ViewerApiSurface } from '../scripts/lib/rv-viewer-api-surface.mjs';
import FIXTURE from './fixtures/rv-viewer-api-surface.json';

const ROOT = resolve(__dirname, '..');

describe('RVViewer public API surface (plan-2364)', () => {
  let surface: ViewerApiSurface;
  let anyCount = 0;
  let anyEntries: string[] = [];
  let typescript = '';
  beforeAll(() => {
    ({ surface, anyCount, anyEntries, typescript } = readViewerApiSurface(ROOT));
  }, 600_000);

  it('reads a real surface — not an unresolved program', () => {
    expect(surface.instance.length).toBeGreaterThan(300);
    expect(surface.exports.some((e) => e === 'class RVViewer')).toBe(true);
    expect(anyCount, 'most members resolve to any: the imports of rv-viewer.ts did not resolve').toBeLessThan(surface.instance.length / 4);
  });

  it('no public type silently resolves to any', () => {
    // Exports and the static side count too: an unresolved exported type would pin "any" in the
    // fixture and hide every later change to its shape.
    expect(anyEntries).toEqual(FIXTURE.anyEntries);
  });

  it('is read with the TypeScript version the fixture was written with', () => {
    // typeToString output is stable within a version, not across versions: after a TypeScript
    // upgrade rewrite the fixture in its own commit and review the diff.
    expect(typescript).toBe(FIXTURE.typescript);
  });

  it('module exports are unchanged', () => {
    expect(surface.exports).toEqual(FIXTURE.exports);
  });

  it('instance members of RVViewer are unchanged', () => {
    expect(surface.instance).toEqual(FIXTURE.instance);
  });

  it('static members of RVViewer are unchanged', () => {
    expect(surface.static).toEqual(FIXTURE.static);
  });
});
