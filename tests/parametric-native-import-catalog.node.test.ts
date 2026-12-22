// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2429 reduction — a catalog download (Asset Manager, Onshape, a hosted
 * library) takes the origin its RESPONSE recorded (`readTrackedBody`), not the
 * catalog URL: a redirect, even to the same origin, is never same-origin and
 * never local. Reading bytes preserves the Three definition for later consent.
 * Real HTTP (two ports = two origins), real `Response.url` / `redirected`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { originTestServer } from './helpers/rv-origin-test-server';
import { itemsToAssetImports } from '../src/core/import/rv-import-asset';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';

/** A minimal GLB (JSON chunk only) with one Three family node. */
function familyGlb(): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Fam', extras: { realvirtual: { ParametricComponent: { Runtime: 'Three', Code: 'function generate(){}' } } } }],
  }));
  const padded = (json.byteLength + 3) & ~3;
  const out = new Uint8Array(20 + padded);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true); view.setUint32(4, 2, true); view.setUint32(8, out.byteLength, true);
  view.setUint32(12, padded, true); view.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20); out.set(json, 20);
  return out.buffer;
}
const hasFamily = (glb: ArrayBuffer) => !!(parseGlbChunks(glb).json.nodes as Array<{ extras?: { realvirtual?: Record<string, unknown> } }>)[0]
  ?.extras?.realvirtual?.ParametricComponent;

afterEach(() => { vi.unstubAllGlobals(); });

describe('plan-2429 catalog import: origin from the response', () => {
  it('direct same-origin, foreign and redirected downloads are all not local; a redirect is never same-origin', async () => {
    const server = await originTestServer(familyGlb());
    vi.stubGlobal('location', { href: `${server.page}/`, origin: server.page });
    try {
      const entry = (name: string, glbUrl: string) => ({ kind: 'catalog', entries: [{ id: name, name, glbUrl }] }) as never;
      const units = await itemsToAssetImports([
        entry('direct', `${server.page}/model.glb`),
        entry('foreign', `${server.foreign}/model.glb`),
        entry('redirect-local', `${server.page}/redirect-local`),
        entry('redirect-foreign', `${server.page}/redirect-foreign`),
      ]);
      expect(units.map(u => u.origin.originClass)).toEqual(['same-origin-http', 'foreign-or-unknown', 'foreign-or-unknown', 'foreign-or-unknown']);
      for (const unit of units) {
        expect(hasFamily(unit.glb)).toBe(true);

      }
    } finally { await server.close(); }
  });

  it('a GLB item without a stated origin is not local', async () => {
    const [unit] = await itemsToAssetImports([{ kind: 'glb', bytes: familyGlb(), suggestedName: 'x.glb' } as never]);
    expect(unit!.origin.originClass).toBe('foreign-or-unknown');
  });
});
