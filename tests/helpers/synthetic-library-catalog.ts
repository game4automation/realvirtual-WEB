// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { deriveChips } from '../../src/core/library/library-chips';
import type { LibraryCatalogEntry } from '../../src/core/library/library-types';
import { toCatalogEntry } from '../../src/core/library/project-library-entries';

// Include a folder name and a category name among the authored collections.
const collections = ['Antriebe/Servo/AM8000', 'custom', 'Assembly', 'Favorites', 'Inspection', 'Maintenance'];

/** Spread the parts over 130 leaf folders and derive their prefixes exactly as a project does. */
export function syntheticLibraryCatalog(): LibraryCatalogEntry[] {
  return Array.from({ length: 4600 }, (_, i) => {
    const folder = i % 130;
    const root = folder < 65 ? 'Antriebe' : 'Motors';
    const family = folder % 2 === 0 ? 'Servo' : 'Stepper';
    const name = `Part ${String(i + 1).padStart(4, '0')}`;
    return toCatalogEntry({
      id: `part-${i + 1}`,
      name,
      path: `${root}/${family}/AM${8000 + folder}/${name}.glb`,
      collections: i % 10 === 1 ? [collections[Math.floor(i / 10) % collections.length]] : [],
    });
  });
}

export function syntheticLibraryChips(entries: LibraryCatalogEntry[] = syntheticLibraryCatalog()) {
  return deriveChips(entries);
}
