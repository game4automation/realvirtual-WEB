// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Switch-only access to the instancer's existing queue and load bookkeeping. */
import { MAX_PARAMETRIC_DEPTH, isParametricReferenceNode } from './rv-placement-reference-scan';
import { PLACEMENT_CAP_REPORTED_NODES, type PlacementInstancer } from './rv-placement-instancer';
import { whenInitWorkSettled } from './rv-init-work';
import type { SwitchHost } from './rv-placement-switch';
import { getAssetOverrides } from './rv-asset-reference';

export function createPlacementSwitchHost(placements: PlacementInstancer): SwitchHost {
  return {
    buildsIdle: () => placements._materializing.size === 0,
    // plan-2810 A1: the armed source of this scene expired (another open began).
    expired: () => !!placements._refSource && !placements._armed,
    waitInit: () => whenInitWorkSettled(),
    hasInstance: node => placements.instanceOf(node) !== null,
    ownsOccurrence: (node, occurrence) => placements._instanceByOcc.get(occurrence)?.root === node,
    reset: (entry, enabled, current) => {
      if (placements._deps.resetDefault) return placements._deps.resetDefault(entry, enabled, current);
      if (current()) placements.release(entry.node);
    },
    build: (entry, hooks) => { placements.materializeDeferred([entry], hooks); },
    live: (node, hooks) => (hooks?.isLive ?? placements._deps.isLive)?.(node) ?? true,
    adjust: (total, built) => { placements._total += total; placements._materialized += built; },
    forget: entry => {
      placements._unresolved.delete(entry.id); placements._liveQualified.delete(entry.id);
      if (placements._unresolved.size === 0) placements._clearUnresolved();
      if (placements._liveQualified.size === 0) placements._stopLiveWatch();
    },
    restore: occurrence => {
      // Disabled occurrences retain their authored overrides in the document.
      // Re-derive the routes from surviving outer placements when enabling;
      // ordinary loading needs no second parked/retained override inventory.
      for (const [parent, instance] of [...placements._instanceByOcc].sort(([a], [b]) => a.split('/').length - b.split('/').length)) {
        if (!occurrence.startsWith(parent + '/') || instance.released) continue;
        const context = placements._materializations.get(instance);
        if (!context) continue;
        const entry = placements.placementEntries().find(e => e.node === instance.root);
        const overrides = getAssetOverrides(instance.root)
          ?? (entry ? context.hooks?.overridesOf?.(entry) : undefined) ?? context.spec.overrides;
        placements._applyOverrides(instance, { ...context.spec, overrides });
      }
    },
    routed: placements._routed,
    changed: () => placements._notifyIdle(),
    reserve: entry => placements._reserveParametric(entry),
    refused: (entry, reason) => placements._reportNestedRefusal(entry, reason),
    keyOf: entry => placements.keyOf(entry.ref, entry.scope ?? null),
    maxParamDepth: MAX_PARAMETRIC_DEPTH,
    parametric: entry => isParametricReferenceNode(entry.node),
    cap: () => placements.maxPlacementsPerLoad, total: () => placements._total,
    capReached: entry => {
      placements._capRefused++;
      if (placements._capNodes.length < PLACEMENT_CAP_REPORTED_NODES) placements._capNodes.push(entry.node);
      placements._deps.onCapReached?.({ cap: placements.maxPlacementsPerLoad,
        refused: placements._capRefused, nodes: [...placements._capNodes] });
    },
  };
}
