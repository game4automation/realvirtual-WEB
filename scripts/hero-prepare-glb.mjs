// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { applyHideToGlb } from '../src/embed/rv-embed-glb-hide-core.mjs';
import { nodesById, patchGlbJson } from '../src/embed/rv-embed-glb-hide-core.mjs';

/**
 * Capture preparation, in memory only. Feed the result to the full viewer's GLB
 * request before prepareAndBake, using the same original and ids as live embed.
 * @param {Uint8Array} originalBytes
 * @param {string[]} hideIds
 * @param {{ removeComponents?: Array<{ node: string, component: string }> }} [options]
 * @returns {{ bytes: Uint8Array, applied: string[], removed: Array<{node: string, component: string}> }}
 */
export function prepareHeroGlb(originalBytes, hideIds, options = {}) {
  // Copy the view's exact range: Node Buffers may share a larger backing store.
  const input = new ArrayBuffer(originalBytes.byteLength);
  new Uint8Array(input).set(originalBytes);
  const result = applyHideToGlb(input, hideIds);
  if (result.missing.length) throw new Error(`Hero hide ids not found: ${result.missing.join(', ')}`);
  // Capture-only transform seam: named-node component removal belongs HERE,
  // on these bytes before the bake, shared explicitly with capture inputs.
  // The scope decided on 2026-11-18 uses authored NodeIds, exactly like hide;
  // the live embed calls only applyHideToGlb and never this transformation.
  const removals = options.removeComponents ?? [];
  if (!removals.length) return { bytes: new Uint8Array(result.bytes), applied: result.applied, removed: [] };
  const patched = patchGlbJson(result.bytes, doc => {
    const removed = [];
    for (const { node, component } of removals) {
      const matches = nodesById(doc, node);
      if (!matches.length) throw new Error(`Hero component node not found: ${node} (${component})`);
      for (const match of matches) {
        const rv = match.extras.realvirtual;
        // Exact keys only: suffixed duplicates require their own explicit request.
        if (!Object.hasOwn(rv, component)) {
          throw new Error(`Hero node ${node} does not carry component ${component}`);
        }
        delete rv[component];
      }
      removed.push({ node, component });
    }
    return removed;
  });
  return { bytes: new Uint8Array(patched.bytes), applied: result.applied, removed: patched.result };
}
