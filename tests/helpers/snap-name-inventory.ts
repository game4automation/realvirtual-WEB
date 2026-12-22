// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { readGlb } from '../../scripts/lib/rv-glb.mjs';

/** Read JSON names/extras only through the shared GLB container helper; no geometry decode.
 * The inventory is strict: missing folders, LFS pointers and malformed GLBs fail the test.
 * Loader dedup is transient and its _rvOrigName marker is stripped on export, so no
 * serialized name is excused by guessing that a numeric suffix came from the loader. */
export function snapNameInventory(root: string) {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.toLowerCase().endsWith('.glb')) files.push(file);
    }
  };
  walk(root);
  const suffixed: Array<{ file: string; nodeIndex: number; name: string }> = [];
  let snaps = 0;
  for (const file of files.sort()) {
    const { json } = readGlb(readFileSync(file)) as { json: { nodes?: Array<{ name?: string }> } };
    (json.nodes ?? []).forEach((node, nodeIndex) => {
      if (!node.name?.startsWith('Snap-')) return;
      snaps++;
      if (/_[0-9]+$/.test(node.name)) suffixed.push({ file: relative(root, file), nodeIndex, name: node.name });
    });
  }
  return { glbs: files.length, snaps, suffixed };
}
