// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLibraryProject, buildLocalCatalog, libraryComponentType } from '../scripts/build-local-library-catalog.mjs';
import { writeGlb } from '../scripts/lib/rv-glb.mjs';
import { toCatalogEntry } from '../src/core/library/project-library-entries';
import { normalizeCatalogEntry } from '../src/core/library/library-store';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(type: string) {
  return { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Unrelated asset name', extras: { realvirtual: { [type]: { _fullTypeName: `realvirtual.${type}`, _version: 1 } } } }] };
}

describe('catalog componentType from GLB to runtime', () => {
  it.each(['Conveyor', 'Turntable', 'ChainTransferUnit', 'OverheadConveyor', 'Agv', 'Source', 'Sink'])(
    'carries %s through builder, project row, catalog conversion and normalization', async type => {
      const dir = mkdtempSync(join(tmpdir(), 'rv-2667-catalog-')); dirs.push(dir);
      writeFileSync(join(dir, 'Unrelated.glb'), writeGlb(fixture(type)));
      const catalog = await buildLocalCatalog(dir, { filterIgnored: false });
      expect(catalog.entries[0].componentType).toBe(type);
      expect(normalizeCatalogEntry({ ...catalog.entries[0], category: 'custom' }, 'https://example.test/library/').componentType).toBe(type);
      const row = buildLibraryProject(catalog).documents[0];
      expect(row.componentType).toBe(type);
      // The same project-row path serves app, Private and hosted libraries.
      for (const baseUrl of ['https://app.test/library/', 'https://private.test/library/', 'https://cdn.test/library/']) {
        const entry = toCatalogEntry({ ...row }, { keyBy: 'document' });
        expect(entry.componentType).toBe(type);
        expect(normalizeCatalogEntry(entry, baseUrl).componentType).toBe(type);
      }
      expect(toCatalogEntry({ ...row }).componentType).toBe(type);
    },
  );

  it('reads the default scene payload, ignores inner payloads and unrelated component keys', () => {
    expect(libraryComponentType({ scene: 1, scenes: [{ nodes: [0] }, { nodes: [], extras: { realvirtual: { Agv: {} } } }], nodes: [] })).toBe('Agv');
    expect(libraryComponentType({ scenes: [{ nodes: [0] }], nodes: [
      { children: [1], extras: { realvirtual: { Sensor: {} } } }, { extras: { realvirtual: { Conveyor: {} } } },
    ] })).toBeUndefined();
    expect(libraryComponentType(fixture('NotAMaterialFlowType'))).toBeUndefined();
    expect(normalizeCatalogEntry({ glbUrl: 'plain.glb' }, 'https://example.test/').componentType).toBeUndefined();
  });

  it('refuses ambiguous root declarations rather than choosing an arbitrary type', () => {
    const json = fixture('Conveyor');
    Object.assign(json.nodes[0].extras.realvirtual, { Turntable: {} });
    expect(() => libraryComponentType(json)).toThrow(/Ambiguous/);
  });
});
