// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * TransportFacadeImpl — read-only iteration over TransportSurfaces.
 * Phase 4a of plan-182.
 *
 * RVTransportManager.surfaces is an array (not a Map). Paths are resolved via
 * NodeRegistry.getPathForNode using the surface's .node property.
 */

import type { TransportFacade } from '../rv-plugin-context';
import type { RVTransportSurface } from '../engine/rv-transport-surface';
import type { RVTransportManager } from '../engine/rv-transport-manager';
import type { NodeRegistry } from '../engine/rv-node-registry';
import type { RVMovingUnit, InstancedMovingUnit } from '../engine/rv-mu';

function visitMU(mu: RVMovingUnit | InstancedMovingUnit, fn: (mu: RVMovingUnit | InstancedMovingUnit) => void): void {
  if (mu.logicalLifecycleEnded) return;
  fn(mu);
  if (!mu.isInstanced) {
    for (let i = 0; i < mu.loadedMus.length; i++) visitMU(mu.loadedMus[i], fn);
  }
}

/** The part of `SimDesControl` the facade reads (LOP #465). */
interface DesMuSource {
  forEachMuVisual?(fn: (mu: RVMovingUnit | InstancedMovingUnit) => void): void;
}

export class TransportFacadeImpl implements TransportFacade {
  constructor(
    private readonly _manager: RVTransportManager,
    private readonly _registry: NodeRegistry | null,
    /** LOP #465: the DES run's MU source (`SimDesControl`), null outside DES mode. */
    private readonly _desSource: () => DesMuSource | null = () => null,
  ) {}

  /** Reused visitor over the DES visuals (no per-call closure; re-entrancy safe). */
  private _desFn: ((mu: RVMovingUnit | InstancedMovingUnit) => void) | null = null;
  private readonly _visitDes = (mu: RVMovingUnit | InstancedMovingUnit): void => { visitMU(mu, this._desFn!); };

  forEachMU(fn: (mu: RVMovingUnit | InstancedMovingUnit) => void): void {
    for (let i = 0; i < this._manager.mus.length; i++) visitMU(this._manager.mus[i], fn);
    // Preplaced MUs have data immediately after load, before simulation puts
    // them into the active collection. Passive loads were visited with their carrier.
    for (let i = 0; i < this._manager.preplacedMUs.length; i++) {
      const mu = this._manager.preplacedMUs[i];
      if (!mu.loadedOn && !this._manager.hasMU(mu)) visitMU(mu, fn);
    }
    // LOP #465: in DES mode the MUs live in the DES runner, not in the transport
    // manager (its list stays empty there), so the two never overlap.
    const des = this._desSource();
    if (des?.forEachMuVisual) {
      const outer = this._desFn;
      this._desFn = fn;
      try { des.forEachMuVisual(this._visitDes); } finally { this._desFn = outer; }
    }
  }

  forEachSurface(fn: (surface: RVTransportSurface, path: string) => void): void {
    for (const surface of this._manager.surfaces) {
      const path = this._registry?.getPathForNode(surface.node) ?? surface.node.name;
      fn(surface, path);
    }
  }

  getSurfaceByPath(path: string): RVTransportSurface | null {
    for (const surface of this._manager.surfaces) {
      const surfacePath = this._registry?.getPathForNode(surface.node) ?? surface.node.name;
      if (surfacePath === path) return surface;
    }
    return null;
  }
}
