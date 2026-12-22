// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Vector3, type Object3D } from 'three';
import { CommandError, type CommandContext, type CommandImpl } from '../hmi/rv-command-registry';
import { NodeRegistry } from './rv-node-registry';
import { resolveNodeInput } from './rv-node-input-resolve';
import { mirrorPositionGltfUnity } from './rv-coordinate-utils';
import { isTestScopeMU } from './rv-test-scope-mu';
import type { RVMovingUnit, InstancedMovingUnit } from './rv-mu';

interface MuListArgs {
  sensor?: string;
  path?: string;
  near?: [number, number, number];
  radiusMm?: number;
}
type MU = RVMovingUnit | InstancedMovingUnit;
const LIMIT = 200;

export function resolveMUCommandNode(ctx: CommandContext, input: string): Object3D | null {
  const registry = ctx.viewer.registry;
  return registry ? resolveNodeInput(registry, input) : null;
}

function refusal(ctx: CommandContext, a: MuListArgs): string | null {
  for (const key of ['sensor', 'path'] as const) {
    if (a[key] !== undefined && (typeof a[key] !== 'string' || !a[key]!.trim())) return `${key} must be a non-empty string`;
  }
  if (a.near !== undefined && (!Array.isArray(a.near) || a.near.length !== 3 || !a.near.every(v => typeof v === 'number' && Number.isFinite(v)))) return 'near must contain three finite numbers (Unity millimetres)';
  if (a.radiusMm !== undefined && (typeof a.radiusMm !== 'number' || !Number.isFinite(a.radiusMm) || a.radiusMm < 0)) return 'radiusMm must be a finite non-negative number';
  if (a.near !== undefined && a.radiusMm === undefined) return 'radiusMm is required with near';
  if (a.radiusMm !== undefined && a.near === undefined) return 'near is required with radiusMm';
  const tm = ctx.viewer.transportManager;
  if (!tm) return ctx.viewer.simulationKernel?.mode === 'des' ? 'des-not-supported' : 'No transport simulation loaded';
  if (!ctx.viewer.registry) return 'No model loaded';
  if (a.sensor && !tm.sensors.some(s => s.node === resolveMUCommandNode(ctx, a.sensor!))) return `sensor not found: ${a.sensor}`;
  if (a.path && !resolveMUCommandNode(ctx, a.path)) return `path not found: ${a.path}`;
  return null;
}

// DES reads are supported whenever a TransportManager exists; otherwise refuse des-not-supported.
export const muList: CommandImpl<MuListArgs, unknown> = {
  enabled: (ctx, args) => {
    const reason = refusal(ctx, args ?? {});
    return reason ? { reason } : true;
  },
  run: (ctx, args) => {
    const a = args ?? {};
    const reason = refusal(ctx, a);
    if (reason) throw new CommandError(reason);
    const registry = ctx.viewer.registry;
    if (!registry) throw new CommandError('No model loaded');
    const tm = ctx.viewer.transportManager!;
    const sensor = a.sensor ? tm.sensors.find(s => s.node === resolveMUCommandNode(ctx, a.sensor!)) : undefined;
    const occupant = sensor?.occupiedMU;
    const root = a.path ? resolveMUCommandNode(ctx, a.path) : null;
    const pathFor = (node: Object3D) => registry.getPathForNode(node) ?? NodeRegistry.computeNodePath(node);
    const seen = new Set<MU>();
    const mus: {
      id: number; path: string | null; address: string | null;
      carrier: { id: number; path: string } | null; loads: number[];
      position: [number, number, number]; sourceName: string; createdByTestScope: boolean;
    }[] = [];
    let total = 0;
    const world = new Vector3();
    const near = a.near ? [...a.near] as [number, number, number] : null;
    if (near) mirrorPositionGltfUnity(near);
    const matches = (mu: MU): void => {
      if (mu.markedForRemoval || mu.logicalLifecycleEnded) return;
      const node = mu.isInstanced ? null : mu.node;
      if (root) {
        let parent: Object3D | null = node;
        while (parent && parent !== root) parent = parent.parent;
        if (!parent) return;
      }
      if (near) {
        mu.getWorldPosition(world);
        const dx = world.x * 1000 - near[0];
        const dy = world.y * 1000 - near[1];
        const dz = world.z * 1000 - near[2];
        if (dx * dx + dy * dy + dz * dz > a.radiusMm! * a.radiusMm!) return;
      }
      total++;
      if (mus.length >= LIMIT) return;
      if (!near) mu.getWorldPosition(world);
      const position: [number, number, number] = [world.x * 1000, world.y * 1000, world.z * 1000];
      mirrorPositionGltfUnity(position);
      const carrier = mu.isInstanced ? null : mu.loadedOn;
      mus.push({
        id: mu.id,
        path: node ? pathFor(node) : null,
        carrier: carrier ? { id: carrier.id, path: pathFor(carrier.node) } : null,
        loads: mu.isInstanced ? [] : mu.loadedMus.map(load => load.id),
        address: node ? registry.getAddressForNode(node) : null,
        position, sourceName: mu.sourceName, createdByTestScope: isTestScopeMU(mu),
      });
    };
    const visit = (mu: MU): void => {
      if (seen.has(mu)) return;
      seen.add(mu);
      matches(mu);
      if (!mu.isInstanced) for (const load of mu.loadedMus) visit(load);
    };
    if (sensor) {
      if (occupant) matches(occupant);
    } else {
      for (const mu of tm.mus) visit(mu);
    }
    return { mus, total, truncated: total > mus.length };
  },
};
