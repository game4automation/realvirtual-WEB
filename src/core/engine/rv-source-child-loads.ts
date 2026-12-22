// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-source-child-loads.ts — a Source template with MUs inside (a loaded pallet,
 * a tray of cells). `RVSource.setTemplate` loads this module on demand, and only
 * when its template has a child MU, so ordinary sources keep it out of the
 * startup bundle; the source spawns nothing until it has arrived.
 *
 * Each spawn turns the copies of those MUs into MUs of their own and registers
 * them as passive loads of the spawned carrier — the same objects and the same
 * load rule as pre-placed MUs (plan-516): a load rests on the nearest MU below it
 * (`resolveLoads`), a Grip can pick each one, and until then it rides along. A
 * child MU that rests on nothing is still part of the template and rides on the
 * carrier itself. The carrier's own box excludes the child MUs, or a carton stack
 * would make the pallet as tall as the stack and no carton would rest on it.
 */

import { Box3, Vector3, type Object3D } from 'three';
import { RVMovingUnit } from './rv-mu';
import { computeMUColliderFrameBox, isMUNode } from './rv-mu-collider-bounds';
import { loadMu, readLoadSeatDepth, resolveLoads, type MULoadHost } from './rv-mu-load';
import { emitLogicalSpawn } from './rv-mu-lifecycle-hooks';
import { cloneTemplateOf } from './rv-runtime-clone';

/** A child MU of a template, with its authored seat depth. */
export interface TemplateChildMU { node: Object3D; seatDepth: number }

/** What a source with such a template keeps: whether it applies, and the per-spawn step. */
export interface TemplateLoads {
  /** The template really has child MUs (spawns must use real clones). */
  readonly active: boolean;
  readonly children: readonly TemplateChildMU[];
  /** Build the loads of one spawned carrier; returns them (empty when inactive). */
  spawn(carrier: RVMovingUnit, clone: Object3D, host: MULoadHost | null, sourceName: string, scope: object): RVMovingUnit[];
}

/**
 * The MU nodes below `template` (not the template itself), nested ones included.
 * Editor-only ghost / overlay / preview subtrees are skipped — they are never part
 * of a spawned MU.
 */
export function collectTemplateChildMUs(template: Object3D): TemplateChildMU[] {
  const out: TemplateChildMU[] = [];
  const visit = (node: Object3D): void => {
    for (const child of node.children) {
      const ud = child.userData;
      if (ud?._isSourceGhost || ud?._isGhostOverlay || ud?._isSourcePreview) continue;
      if (isMUNode(child)) out.push({ node: child, seatDepth: readLoadSeatDepth(child) });
      visit(child);
    }
  };
  visit(template);
  return out;
}

/** Passive loads never reach the active removal loop; release those still riding along. */
function adoptLoadDisposal(mu: RVMovingUnit): void {
  mu.adoptResource({
    dispose(): void {
      for (const load of mu.loadedMus) load.dispose();
    },
  });
}

/**
 * Prepare `template` once per `setTemplate`. `remeasure` re-measures the carrier's
 * transport box without the given child MU subtrees (the source's own measuring).
 */
export function templateLoads(template: Object3D, remeasure: (exclude: ReadonlySet<Object3D>) => void): TemplateLoads {
  const children = collectTemplateChildMUs(template);
  if (children.length === 0) return { active: false, children, spawn: () => [] };
  remeasure(new Set(children.map((c) => c.node)));
  return {
    active: true,
    children,
    spawn: (carrier, clone, host, sourceName, scope) => spawnTemplateLoads(carrier, clone, children, host, sourceName, scope),
  };
}

/** Build the loads of one spawned `carrier` from the copies of the template's child MUs. */
export function spawnTemplateLoads(
  carrier: RVMovingUnit,
  clone: Object3D,
  children: readonly TemplateChildMU[],
  host: MULoadHost | null,
  sourceName: string,
  scope: object,
): RVMovingUnit[] {
  clone.updateWorldMatrix(true, true);
  // Pairing was recorded before helper subtrees were pruned. Indices and names
  // can no longer identify the copy reliably (ghost siblings, duplicate names).
  const copies = new Map<Object3D, Object3D>();
  clone.traverse((copy) => {
    const templateNode = cloneTemplateOf(copy);
    if (templateNode) copies.set(templateNode, copy);
  });
  const loads: RVMovingUnit[] = [];
  const box = new Box3();
  for (const { node, seatDepth } of children) {
    const copy = copies.get(node);
    if (!copy) continue;
    computeMUColliderFrameBox(copy, box);
    const half = box.isEmpty() ? undefined : box.getSize(new Vector3()).multiplyScalar(0.5);
    const center = box.isEmpty() ? undefined : box.getCenter(new Vector3());
    const load = new RVMovingUnit(copy, sourceName, half, center);
    adoptLoadDisposal(load);
    load.refreshDetectionShape();
    load.loadSeatDepth = seatDepth;
    loads.push(load);
    emitLogicalSpawn(scope, load, node);
  }
  if (loads.length === 0) return loads;
  adoptLoadDisposal(carrier);
  // resolveLoads also returns the carrier (it rests on the belt, not on an MU).
  for (const free of resolveLoads([carrier, ...loads], host)) {
    if (free !== carrier) loadMu(free, carrier, host);
  }
  return loads;
}
