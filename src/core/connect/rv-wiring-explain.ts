// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-wiring-explain.ts - why is a link missing, why does one exist (`des.wiring`, DES gap #7 / LOP #454).
 *
 * READ-ONLY. The DES binding keeps the inputs and the result of its last topology pass as a
 * {@link WiringSnapshot} ({@link setWiringSnapshot}); {@link explainWiring} reads one component's view of it:
 * its links with the stage that made each (`snap` | `distance` | `sink-output-end` | `explicit`), and the reasons
 * a link is absent. Every threshold comes from the resolver's own constants and readers
 * (`SNAP_PAIR_EPS_M`, `distanceStageRadius`, `distanceStageMetric`, `portRoleOf`); nothing is duplicated here.
 * Lengths in the result are millimetres (contract-component-model rule 7); the resolver itself works in metres.
 */

import { Vector3 } from 'three';
import type { Object3D } from 'three';
import { NodeRegistry } from '../engine/rv-node-registry';
import { SNAP_PAIR_EPS_M } from './snap-pairing';
import {
  distanceStageAccepts,
  distanceStageCompatible,
  distanceStageEmits,
  distanceStageMetric,
  distanceStageRadius,
  portRoleOf,
  type Connectable,
  type ConnectionLink,
  type ResolverRegistry,
  type SurfacesOf,
} from './rv-connection-resolver';

/** Inputs and result of one topology pass. */
export interface WiringSnapshot {
  readonly connectables: readonly Connectable[];
  readonly registry: ResolverRegistry | null;
  readonly surfacesOf?: SurfacesOf;
  /** Links of the core resolver (snap + distance). */
  readonly links: readonly ConnectionLink[];
  /** Links of the DES sink stage (output end -> sink), applied after the resolver's. */
  readonly sinkLinks: readonly ConnectionLink[];
}

export type WiringStage = 'snap' | 'distance' | 'sink-output-end' | 'explicit';

export interface WiringLink {
  readonly direction: 'in' | 'out';
  readonly other: string;
  readonly stage: WiringStage;
  readonly distanceMm: number;
  readonly snapIds?: readonly [string, string];
}

export type WiringReasonCode =
  | 'no-snap-pair' | 'snap-unpaired-within-tolerance' | 'belt-direction'
  | 'beyond-radius' | 'no-compatible-candidate' | 'auto-connect-disabled';

export interface WiringSide { readonly component: string; readonly belt: readonly number[] | null; readonly role: 'input' | 'output' }

export interface WiringReason {
  readonly code: WiringReasonCode;
  readonly detail: string;
  readonly snap?: string;
  readonly nearestComponent?: string;
  readonly nearestMm?: number;
  readonly toleranceMm?: number;
  readonly radiusMm?: number;
  readonly sides?: readonly WiringSide[];
}

export interface WiringExplanation {
  readonly component: string;
  readonly kind: string;
  readonly links: readonly WiringLink[];
  readonly reasons: readonly WiringReason[];
}

let current: WiringSnapshot | null = null;

/** The binding publishes its last topology pass here (null clears it on rebind / dispose). */
export function setWiringSnapshot(s: WiringSnapshot | null): void { current = s; }
export function getWiringSnapshot(): WiringSnapshot | null { return current; }

const toMm = (m: number): number => Math.round(m * 1e6) / 1e3;
const nameOf = (n: Object3D): string => NodeRegistry.computeNodePath(n) || n.name || n.uuid;
const _a = new Vector3();
const _b = new Vector3();
const _d = new Vector3();

export function explainWiring(snap: WiringSnapshot, target: Object3D): WiringExplanation {
  const self = snap.connectables.find((c) => c.root === target);
  const component = nameOf(target);
  if (!self) return { component, kind: '', links: [], reasons: [] };

  const links: WiringLink[] = [];
  const add = (l: ConnectionLink, stage: WiringStage): void => {
    if (l.from === target) links.push({ direction: 'out', other: nameOf(l.to), stage, distanceMm: toMm(l.distance), snapIds: l.snapIds });
    else if (l.to === target) links.push({ direction: 'in', other: nameOf(l.from), stage, distanceMm: toMm(l.distance), snapIds: l.snapIds });
  };
  for (const l of snap.links) add(l, l.via);
  for (const l of snap.sinkLinks) add(l, 'sink-output-end');
  for (const to of self.existingNext ?? []) {
    links.push({ direction: 'out', other: nameOf(to), stage: 'explicit', distanceMm: 0 });
  }
  const hasOut = links.some((l) => l.direction === 'out');

  const reasons: WiringReason[] = [];
  const reg = snap.registry;
  const others = snap.connectables.filter((c) => c.root !== target);
  const linkBetween = (x: Object3D, y: Object3D): boolean =>
    snap.links.some((l) => (l.from === x && l.to === y) || (l.from === y && l.to === x));

  if (reg) {
    for (const sp of reg.getByOwnerRoot(target)) {
      if (!sp.pairedSnapId) {
        sp.object3D.updateWorldMatrix(true, false);
        sp.object3D.getWorldPosition(_a);
        let best: { c: Connectable; d: number } | null = null;
        for (const o of others) {
          for (const op of reg.getByOwnerRoot(o.root)) {
            op.object3D.updateWorldMatrix(true, false);
            op.object3D.getWorldPosition(_b);
            const d = _a.distanceTo(_b);
            if (!best || d < best.d) best = { c: o, d };
          }
        }
        const within = best !== null && best.d <= SNAP_PAIR_EPS_M;
        reasons.push({
          code: within ? 'snap-unpaired-within-tolerance' : 'no-snap-pair',
          snap: sp.object3D.name,
          nearestComponent: best ? nameOf(best.c.root) : undefined,
          nearestMm: best ? toMm(best.d) : undefined,
          toleranceMm: toMm(SNAP_PAIR_EPS_M),
          detail: best === null
            ? `snap ${sp.object3D.name} has no other snap in the scene`
            : within
              ? `snap ${sp.object3D.name} lies within ${toMm(SNAP_PAIR_EPS_M)} mm of ${nameOf(best.c.root)} (${toMm(best.d)} mm) but was not paired: type, flow or occupancy does not match`
              : `no snap pair within ${toMm(SNAP_PAIR_EPS_M)} mm of ${sp.object3D.name}: nearest is ${nameOf(best.c.root)} at ${toMm(best.d)} mm`,
        });
        continue;
      }
      const partner = reg.getById(sp.pairedSnapId);
      if (!partner || partner.ownerRoot === target) continue;
      if (!snap.connectables.some((c) => c.root === partner.ownerRoot) || linkBetween(target, partner.ownerRoot)) continue;
      const mine = portRoleOf(target, sp, partner, snap.surfacesOf);
      const theirs = portRoleOf(partner.ownerRoot, partner, sp, snap.surfacesOf);
      if (mine !== 'input' || theirs !== 'input') continue;
      const belt = (r: Object3D): number[] | null => {
        const s = snap.surfacesOf?.(r)[0];
        if (!s) return null;
        s.getWorldDirection(_d);
        return [_d.x, _d.y, _d.z].map((v) => Math.round(v * 1e6) / 1e6 + 0);
      };
      const sides: WiringSide[] = [
        { component, belt: belt(target), role: mine },
        { component: nameOf(partner.ownerRoot), belt: belt(partner.ownerRoot), role: theirs },
      ];
      reasons.push({
        code: 'belt-direction', snap: sp.object3D.name, sides,
        detail: `${component} and ${sides[1].component} are snapped at ${sp.object3D.name}, but both belts run towards the joint, so neither side is an output`,
      });
    }
  }

  if (!hasOut && distanceStageEmits(self)) {
    let best: { c: Connectable; d: number } | null = null;
    for (const o of others) {
      if (!distanceStageAccepts(o) || !distanceStageCompatible(self, o)) continue;
      const d = distanceStageMetric(self, o);
      if (!best || d < best.d) best = { c: o, d };
    }
    const radius = distanceStageRadius(self);
    if (!best) {
      reasons.push({ code: 'no-compatible-candidate', detail: `${component} has no downstream candidate of a compatible type in the scene` });
    } else if (best.d > radius) {
      reasons.push({
        code: 'beyond-radius', nearestComponent: nameOf(best.c.root), nearestMm: toMm(best.d), radiusMm: toMm(radius),
        detail: `the nearest candidate ${nameOf(best.c.root)} is ${toMm(best.d)} mm away; the distance stage reaches ${toMm(radius)} mm`,
      });
    }
  } else if (!hasOut && !distanceStageEmits(self) && self.kind !== 'sink' && self.autoConnect && !self.autoConnect.enabled) {
    reasons.push({ code: 'auto-connect-disabled', detail: `${component} has auto-connect switched off` });
  }

  return { component, kind: self.kind, links, reasons };
}
