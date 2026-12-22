// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * sink-output-end.ts — the OUTPUT END → SINK stage of the DES topology pass.
 *
 * DEMO interim (plan-2490 is the real fix)
 *
 * The core resolver's distance fallback measures from the CENTRE of an emitter
 * to the bounds of an acceptor, within the emitter's radius (1 m by default).
 * A sink placed just beyond the end of a conveyor that is longer than twice
 * that radius is therefore out of reach: a 3 m roller conveyor has its centre
 * 1.5 m from its end, and a line built from library parts that ends in a pallet
 * sink never flowed (every conveyor before it ran full and stood Blocked).
 *
 * This stage closes that gap by position and direction, never by a name: a
 * conveyor the resolver left WITHOUT a downstream takes the sink that sits at
 * its output end — the point where its transport axis (through the centre of
 * its world bounds, along the travel direction of its first transport surface)
 * leaves those bounds — within the conveyor's radius and no further off that
 * axis than {@link OUTPUT_END_AXIS_TOLERANCE}. One sink per conveyor end, one
 * conveyor end per sink; a sink something already feeds is not offered.
 *
 * Lives beside the DES binding (loaded with DES) rather than in the core
 * resolver because only the DES topology reads distance links, and the resolver
 * is on the startup path. Pure: returns links, mutates nothing.
 */

import { Box3, Vector3, type Object3D } from 'three';
import { stableNodeOrderKey } from '../../core/engine/rv-decode-identity';
import type { Connectable, ConnectionLink, SurfacesOf } from '../../core/connect/rv-connection-resolver';

/** Side tolerance (m): how far off the conveyor's transport axis a sink may sit. */
const OUTPUT_END_AXIS_TOLERANCE = 0.5;

const _dir = new Vector3();
const _end = new Vector3();
const _near = new Vector3();

/** World bounds of a node, or its world position when the subtree has no geometry. */
interface Bounds { readonly box: Box3; readonly empty: boolean; readonly position: Vector3 }

function boundsOf(node: Object3D, cache: Map<Object3D, Bounds>): Bounds {
  let b = cache.get(node);
  if (!b) {
    node.updateWorldMatrix(true, true);
    const box = new Box3().expandByObject(node);
    b = { box, empty: box.isEmpty(), position: node.getWorldPosition(new Vector3()) };
    cache.set(node, b);
  }
  return b;
}

/** The resolver's reading of a typed radius: a non-positive value means 1 m. */
function radiusOf(c: Connectable): number {
  const max = c.autoConnect?.maxDistance ?? 1.0;
  return max > 0 ? max : 1.0;
}

/** Stable order of two roots (identical across loads; uuid only as the last resort). */
function order(a: Object3D, b: Object3D): number {
  const ka = stableNodeOrderKey(a), kb = stableNodeOrderKey(b);
  if (ka !== kb) return ka < kb ? -1 : 1;
  return a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0;
}

/**
 * Links conveyor → sink for every conveyor without a downstream whose output
 * end a free sink sits at. `links` are the links the core resolver returned
 * for the same `connectables`; the result is to be applied AFTER them.
 */
export function linkSinksAtOutputEnds(
  connectables: readonly Connectable[],
  links: readonly ConnectionLink[],
  surfacesOf: SurfacesOf,
): ConnectionLink[] {
  const emitting = new Set<Object3D>();
  const fed = new Set<Object3D>();
  for (const link of links) { emitting.add(link.from); fed.add(link.to); }
  for (const c of connectables) for (const to of c.existingNext ?? []) { emitting.add(c.root); fed.add(to); }

  const enabled = (c: Connectable): boolean => c.autoConnect?.enabled ?? true;
  const sinks = connectables.filter((c) => c.kind === 'sink' && enabled(c) && !fed.has(c.root));
  if (sinks.length === 0) return [];

  const cache = new Map<Object3D, Bounds>();
  const pairs: { from: Connectable; to: Connectable; distance: number }[] = [];
  for (const from of connectables) {
    if (from.kind !== 'conveyor' || !enabled(from) || emitting.has(from.root)) continue;
    const surface = surfacesOf(from.root)[0];
    const own = boundsOf(from.root, cache);
    if (!surface || own.empty) continue;
    surface.getWorldDirection(_dir);
    if (_dir.lengthSq() < 1e-12) continue;
    _dir.normalize();
    // Output end: bounds centre pushed along the travel direction to the bounds' face.
    const box = own.box;
    box.getCenter(_end).addScaledVector(_dir,
      (Math.abs(_dir.x) * (box.max.x - box.min.x) + Math.abs(_dir.y) * (box.max.y - box.min.y)
        + Math.abs(_dir.z) * (box.max.z - box.min.z)) / 2);
    const radius = radiusOf(from);
    for (const to of sinks) {
      if (to.root === from.root || to.connectionType !== from.connectionType) continue;
      if (from.subType && to.subType && from.subType !== to.subType) continue;
      // Nearest point of the sink's bounds to the output end (the end itself when inside).
      const b = boundsOf(to.root, cache);
      if (b.empty) _near.copy(b.position);
      else _near.copy(_end).clamp(b.box.min, b.box.max);
      _near.sub(_end);
      const along = _near.dot(_dir);
      const side = Math.sqrt(Math.max(0, _near.lengthSq() - along * along));
      if (along < -OUTPUT_END_AXIS_TOLERANCE || side > OUTPUT_END_AXIS_TOLERANCE) continue;
      const distance = _near.length();
      if (distance <= radius) pairs.push({ from, to, distance });
    }
  }

  // Nearest pair first; ties in the stable order of the roots.
  pairs.sort((x, y) => x.distance - y.distance || order(x.from.root, y.from.root) || order(x.to.root, y.to.root));
  const taken = new Set<Object3D>();
  const out: ConnectionLink[] = [];
  for (const p of pairs) {
    if (taken.has(p.from.root) || taken.has(p.to.root)) continue;
    taken.add(p.from.root); taken.add(p.to.root);
    out.push({ from: p.from.root, to: p.to.root, via: 'distance', distance: p.distance, contained: false });
  }
  return out;
}
