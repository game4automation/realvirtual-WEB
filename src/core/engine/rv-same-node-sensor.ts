// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Sensor lookup on a component's own node (plan-2396 F1/F2, G1).
 *
 * `findSameNodeSensor` is the former MUSwitcher lookup, unchanged in behaviour.
 * `resolveStationSensor` adds the three-case rule for components with an optional
 * `Sensor` reference (BarcodeReader, MUDataWriter):
 *  (a) authored value empty (null / absent / '')  -> the Sensor on the own node;
 *  (b) value set and resolved (instance.Sensor is an RVSensor) -> that Sensor
 *      (also covers references set at runtime or in the editor);
 *  (c) value set but not resolved (missing, ambiguous, pending placement) -> NO
 *      sensor, never the one on the own node (node-identity 4, 8; component-model 3, 4).
 * The resolver writes `null` into the instance for (a) and (c) alike, so the
 * authored raw value in `node.userData.realvirtual.<Type>.Sensor` tells them apart.
 * Cold path only (config rebind), no per-tick work.
 */

import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import { RVSensor } from './rv-sensor';
import { findSameNodeSensor } from './rv-mu-switcher';
export { findSameNodeSensor } from './rv-mu-switcher';

export interface StationSensorResolution {
  /** The sensor to bind, or null. */
  readonly sensor: RVSensor | null;
  /** True for case (c): a reference is authored but does not resolve. */
  readonly unresolved: boolean;
}

/** True when the authored `Sensor` value of `componentType` on `node` is non-empty. */
function authoredSensorSet(node: Object3D, componentType: string): boolean {
  const rv = node.userData?.realvirtual as Record<string, unknown> | undefined;
  const block = rv?.[componentType] as Record<string, unknown> | undefined;
  const raw = block?.Sensor;
  return raw !== undefined && raw !== null && raw !== '';
}

/** Three-case sensor resolution for a station component (see file header). */
export function resolveStationSensor(
  node: Object3D, registry: NodeRegistry | null | undefined,
  resolved: unknown, componentType: string,
): StationSensorResolution {
  if (resolved instanceof RVSensor) return { sensor: resolved, unresolved: false };
  if (authoredSensorSet(node, componentType)) return { sensor: null, unresolved: true };
  return { sensor: findSameNodeSensor(node, registry), unresolved: false };
}

/** Problem text for a station without a sensor. */
export function noSensorDetail(unresolved: boolean): string {
  return unresolved
    ? 'Sensor reference does not resolve. Add a Sensor to this node or select one'
    : 'Add a Sensor to this node or select one';
}
