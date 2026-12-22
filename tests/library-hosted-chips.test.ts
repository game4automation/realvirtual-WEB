// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2302 acceptance 2026-11-09: the hosted zone stores parts under
 * `a/<hash>/…`. That path is a storage address, not a category — the filter
 * chips of an online library come from the rows' own `collections` only.
 * A folder library keeps its folder chips (a folder there IS a place).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { installLibraryProjectsProvider, uninstallLibraryProjectsProvider, LIBRARY_PROJECTS_PROVIDER_ID } from '../src/core/library/library-projects-provider';
import { getLibrarySource, resetLibrarySourceRegistryForTests } from '../src/core/library/library-source-registry';
import { deriveChips } from '../src/core/library/library-chips';
import type { LibraryProjectNode, LibraryProjectVia } from '../src/core/library/library-project-loader';
import type { RvDocumentEntry } from '../src/core/project/rv-project-types';

const DOCS = [
  { id: 'pallethandling-loadinggantry', name: 'Loading Gantry', path: 'a/7c9a8916e5394067/LoadingGantry.glb', collections: ['Pallet Handling'] },
  { id: 'misc-part', name: 'Misc Part', path: 'a/0123456789abcdef/MiscPart.glb' },
] as unknown as RvDocumentEntry[];

function install(via: LibraryProjectVia, docs = DOCS) {
  const node: LibraryProjectNode = {
    projectId: 'prj_lib', label: 'Lib', direct: true, placeable: true, neededBy: [], depth: 1,
    state: { kind: 'ready', via, backend: { writable: false } as never, project: null, documents: docs },
  };
  installLibraryProjectsProvider({
    subscribe: () => () => {},
    getNodes: () => [node],
    getNode: () => node,
    markError: () => {},
    invalidate: () => {},
  } as never);
  return getLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, 'prj_lib')!.listEntries();
}

afterEach(() => {
  uninstallLibraryProjectsProvider();
  resetLibrarySourceRegistryForTests();
});

describe('online library filter chips', () => {
  it('Test_HostedLibrary_StoragePath_NoChipFromPath', () => {
    const chips = deriveChips(install('hosted'));
    const keys = chips.map((c) => c.key);
    expect(keys).toEqual(['Pallet Handling']);
    expect(keys.some((k) => k === 'a' || k.startsWith('a/'))).toBe(false);
  });

  it('Test_HostedLibrary_PartWithoutCollection_HasNoChip', () => {
    const entries = install('hosted');
    expect(entries.find((e) => e.id === 'misc-part')?.collections).toBeUndefined();
  });

  it('Test_FolderLibrary_FolderChips_Kept', () => {
    const keys = deriveChips(install('folder')).map((c) => c.key);
    expect(keys).toContain('Pallet Handling');
    expect(keys).toContain('a');
    expect(keys).toContain('a/7c9a8916e5394067');
  });
});
