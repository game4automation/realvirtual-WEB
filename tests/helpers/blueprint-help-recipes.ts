// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ParametricComponentExtras } from '../../src/core/engine/rv-parametric-component';

export interface BlueprintHelpRecipe {
  id: string;
  definition: ParametricComponentExtras;
  boundsMm: { min: number[]; max: number[] };
  partCount: number;
}

/** Parse the exact agent-facing blocks; never maintain a second copy of the rules. */
export function blueprintHelpRecipes(markdown: string): BlueprintHelpRecipe[] {
  const blocks = new Map<string, string>();
  for (const match of markdown.matchAll(/^```(json|js) recipe-([a-z]+)\r?\n([\s\S]*?)^```/gm)) {
    const key = `${match[1]}:${match[2]}`;
    if (blocks.has(key)) throw new Error(`Duplicate recipe block ${key}`);
    blocks.set(key, match[3]);
  }
  const recipes: BlueprintHelpRecipe[] = [];
  for (const [key, source] of blocks) {
    if (!key.startsWith('json:')) continue;
    const id = key.slice(5), code = blocks.get(`js:${id}`);
    if (!code) throw new Error(`Missing recipe code ${id}`);
    const metadata = JSON.parse(source) as Omit<BlueprintHelpRecipe, 'id'>;
    recipes.push({ ...metadata, id, definition: { ...metadata.definition, Code: code } });
  }
  if (blocks.size !== recipes.length * 2) throw new Error('Unpaired recipe blocks');
  return recipes;
}
