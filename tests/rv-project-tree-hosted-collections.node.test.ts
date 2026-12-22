// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect } from 'vitest';
import {
  buildDashboardTree, catalogRootId, type CatalogRootInput, type TreeCatalogEntryInput,
} from '../src/core/project/rv-project-tree-sources';
import {
  buildProjectTree, findTreeNode, walkProjectTree,
} from '../src/core/project/rv-project-tree';
import {
  buildProjectSearchIndex, searchProjectIndex,
} from '../src/core/project/rv-project-tree-search';

const HASH64 = 'b'.repeat(64);
const HASH32 = 'c'.repeat(32);
const ENTRIES: TreeCatalogEntryInput[] = [
  {
    assetId: 'doc-belt', name: 'Belt', path: `a/${HASH64}/stored-belt.glb`,
    collections: ['Conveyors', 'Modules'],
  },
  { assetId: 'doc-clamp', name: 'Clamp', path: `a/${HASH32}/stored-clamp.glb`, collections: [] },
  { assetId: 'doc-roller', name: 'Roller', path: `a/${HASH64}/stored-roller.glb` },
];
const HOSTED: CatalogRootInput = {
  providerId: 'library-projects', sourceId: 'online', label: 'Online Library',
  writable: false, remote: true, sourceKind: 'hosted', entries: ENTRIES,
};
const ROOT_ID = catalogRootId(HOSTED.providerId, HOSTED.sourceId);

function hosted(entries: readonly TreeCatalogEntryInput[] = ENTRIES) {
  return buildDashboardTree({ project: null, catalogs: [{ ...HOSTED, entries }] });
}

describe('hosted catalog tree collections (documents-projects 4)', () => {
  it('shows collection folders and one occurrence in every collection', () => {
    const { roots, refs } = hosted();
    expect(roots[0].files.map(file => file.path)).toEqual([
      'Conveyors/Belt.glb', 'Modules/Belt.glb', 'Clamp.glb', 'Roller.glb',
    ]);
    const nodes = buildProjectTree(roots);
    expect(findTreeNode(nodes, `${ROOT_ID}/Conveyors`)?.kind).toBe('folder');
    expect(findTreeNode(nodes, `${ROOT_ID}/Modules`)?.kind).toBe('folder');
    const first = `${ROOT_ID}/Conveyors/Belt.glb`;
    const second = `${ROOT_ID}/Modules/Belt.glb`;
    expect(findTreeNode(nodes, first)?.kind).toBe('document');
    expect(findTreeNode(nodes, second)?.kind).toBe('document');
    expect(first).not.toBe(second);
    // Different UI keys, the same qualified document id; no storage path in the ref.
    expect(refs.get(first)).toEqual({
      kind: 'catalogAsset', providerId: HOSTED.providerId, sourceId: HOSTED.sourceId,
      assetId: 'doc-belt',
    });
    expect(refs.get(second)).toEqual(refs.get(first));
    expect(new Set(walkProjectTree(nodes).map(node => node.path)).size)
      .toBe(walkProjectTree(nodes).length);
  });

  it('puts entries with empty or absent collections directly under the root', () => {
    const { roots, refs } = hosted();
    const nodes = buildProjectTree(roots);
    expect(nodes[0].children.filter(node => node.kind === 'document').map(node => node.relPath).sort())
      .toEqual(['Clamp.glb', 'Roller.glb']);
    expect(refs.get(`${ROOT_ID}/Clamp.glb`)).toMatchObject({ assetId: 'doc-clamp' });
    expect(refs.get(`${ROOT_ID}/Roller.glb`)).toMatchObject({ assetId: 'doc-roller' });
  });

  it('never exposes storage folders, 64-digit hashes or 32-digit hashes in hosted paths', () => {
    const { roots, refs } = hosted();
    for (const node of walkProjectTree(buildProjectTree(roots))) {
      expect(node.relPath.startsWith('a/')).toBe(false);
      expect(node.relPath.split('/').some(segment => /^(?:[a-f0-9]{64}|[a-f0-9]{32})$/i.test(segment)))
        .toBe(false);
    }
    expect([...refs.keys()].some(path => path.includes('stored-'))).toBe(false);
    // A new storage address changes neither the display keys nor the references.
    const relocated = hosted(ENTRIES.map(entry => ({ ...entry, path: `a/${HASH32}/relocated.glb` })));
    expect(relocated).toEqual({ roots, refs });
  });

  it('keeps folder libraries on their original paths even when entries have collections', () => {
    const entries = [{
      assetId: 'doc-belt', name: 'Belt', path: 'parts/belts/Original.glb',
      collections: ['Conveyors', 'Modules'],
    }];
    const { roots, refs } = buildDashboardTree({
      project: null,
      catalogs: [{ ...HOSTED, remote: false, sourceKind: 'folder', entries }],
    });
    expect(roots[0].files).toEqual([{ path: 'parts/belts/Original.glb', name: 'Belt' }]);
    expect([...refs.keys()]).toEqual([`${ROOT_ID}/parts/belts/Original.glb`]);
    expect(refs.values().next().value).toMatchObject({ assetId: 'doc-belt' });
  });

  it('deduplicates collection names and disambiguates same-name documents per occurrence', () => {
    const { roots, refs } = hosted([
      { ...ENTRIES[0], collections: ['Conveyors', 'Conveyors', 'Modules'] },
      { ...ENTRIES[0], assetId: 'doc-other-belt' },
    ]);
    const paths = roots[0].files.map(file => file.path);
    expect(paths).toEqual([
      'Conveyors/Belt.glb', 'Modules/Belt.glb',
      'Conveyors/Belt (2).glb', 'Modules/Belt (2).glb',
    ]);
    expect(new Set(paths).size).toBe(4);
    expect(refs.size).toBe(4);
    for (const collection of ['Conveyors', 'Modules']) {
      expect(refs.get(`${ROOT_ID}/${collection}/Belt.glb`)).toMatchObject({ assetId: 'doc-belt' });
      expect(refs.get(`${ROOT_ID}/${collection}/Belt (2).glb`))
        .toMatchObject({ assetId: 'doc-other-belt' });
    }
  });

  it('filters each collection display path before adding the uniqueness suffix', () => {
    const seen: string[] = [];
    const { roots, refs } = buildDashboardTree({
      project: null,
      catalogs: [{ ...HOSTED, entries: [ENTRIES[0], { ...ENTRIES[0], assetId: 'doc-other-belt' }] }],
      accept: ({ path }) => { seen.push(path); return path === 'Modules/Belt.glb'; },
    });
    expect(seen).toEqual([
      'Conveyors/Belt.glb', 'Modules/Belt.glb', 'Conveyors/Belt.glb', 'Modules/Belt.glb',
    ]);
    expect(roots[0].files.map(file => file.path)).toEqual(['Modules/Belt.glb', 'Modules/Belt (2).glb']);
    expect(refs.size).toBe(2);
    expect(findTreeNode(buildProjectTree(roots), `${ROOT_ID}/Conveyors`)).toBeNull();
  });

  it('searches both occurrences and resolves each result through the same id ref', () => {
    const { roots, refs } = hosted();
    const groups = searchProjectIndex(buildProjectSearchIndex(buildProjectTree(roots)), 'belt');
    const hits = groups.flatMap(group => group.hits);
    expect(hits).toHaveLength(2);
    expect(new Set(hits.map(hit => hit.entry.node.path)).size).toBe(2);
    for (const hit of hits) {
      expect(refs.get(hit.entry.node.path!)).toMatchObject({ kind: 'catalogAsset', assetId: 'doc-belt' });
    }
    const folders = searchProjectIndex(buildProjectSearchIndex(buildProjectTree(roots)), 'conveyors');
    expect(folders[0].hits[0].entry.node.kind).toBe('folder');
  });

  it.each([
    { name: 'Part', path: `a/${HASH64}/stored.gltf`, expected: 'Part.gltf' },
    { name: 'Part.GLB', path: `a/${HASH64}/stored.glb`, expected: 'Part.GLB' },
    { name: 'Part', path: `https://cdn.example.com/a/${HASH64}/stored.ply?raw=1#file`, expected: 'Part.ply' },
    { name: 'Part', path: '', expected: 'Part.glb' },
    { name: '', path: `a/${HASH64}/stored.glb`, expected: 'Document.glb' },
  ])('uses the display name and file extension: $expected', ({ name, path, expected }) => {
    const { roots } = hosted([{ assetId: 'doc-part', name, path }]);
    expect(roots[0].files[0].path).toBe(expected);
  });
});
