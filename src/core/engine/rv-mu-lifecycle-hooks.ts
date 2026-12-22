// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';

/** Structural engine seam: no component or feature imports. Runtime state only. */
export interface LogicalMU {
  readonly id: number;
  readonly node: Object3D;
  readonly isInstanced: boolean;
  logicalLifecycleEnded: boolean;
  readonly loadedMus?: readonly LogicalMU[];
}

export interface MuLifecycleHooks {
  onLogicalSpawn?(mu: LogicalMU, templateNode: Object3D): void;
  onLogicalConsume?(mu: LogicalMU): void;
  onSimReset?(): void;
}

interface Installation {
  hooks: MuLifecycleHooks;
  active: boolean;
  sequence: number;
  next: Installation | null;
}

interface Registry {
  first: Installation | null;
  last: Installation | null;
  nextSequence: number;
}

const registries = new WeakMap<object, Registry>();

/** The same hook object is installed at most once per scope. Allocation is install-only. */
export function installMuLifecycleHooks(scope: object, hooks: MuLifecycleHooks): void {
  let registry = registries.get(scope);
  if (!registry) {
    registry = { first: null, last: null, nextSequence: 0 };
    registries.set(scope, registry);
  }
  const { first, last } = registry;
  for (let entry = first; entry; entry = entry.next) if (entry.hooks === hooks) return;
  const entry: Installation = { hooks, active: true, sequence: registry.nextSequence++, next: null };
  if (last) last.next = entry;
  else registry.first = entry;
  registry.last = entry;
}

/** Exact-reference removal; an in-flight dispatch can still walk removed links. */
export function uninstallMuLifecycleHooks(scope: object, hooks: MuLifecycleHooks): void {
  const registry = registries.get(scope);
  if (!registry) return;
  let previous: Installation | null = null;
  for (let entry = registry.first; entry; entry = entry.next) {
    if (entry.hooks === hooks) {
      entry.active = false;
      if (previous) previous.next = entry.next;
      else registry.first = entry.next;
      if (registry.last === entry) registry.last = previous;
      return;
    }
    previous = entry;
  }
}

/** All emit paths allocate nothing, and do not even change MU state without hooks. */
export function emitLogicalSpawn(scope: object, mu: LogicalMU, templateNode: Object3D): void {
  const registry = registries.get(scope);
  if (!registry?.first) return;
  mu.logicalLifecycleEnded = false;
  const end = registry.nextSequence;
  for (let entry: Installation | null = registry.first; entry && entry.sequence < end; entry = entry.next) {
    if (entry.active) entry.hooks.onLogicalSpawn?.(mu, templateNode);
  }
}

export function emitLogicalConsume(scope: object, mu: LogicalMU): void {
  const registry = registries.get(scope);
  if (!registry?.first || mu.logicalLifecycleEnded) return;
  // Latch before dispatch: overlapping removal paths and re-entry consume once.
  mu.logicalLifecycleEnded = true;
  const end = registry.nextSequence;
  for (let entry: Installation | null = registry.first; entry && entry.sequence < end; entry = entry.next) {
    if (entry.active) entry.hooks.onLogicalConsume?.(mu);
  }
  // Passive loads leave with their carrier and never visit the active removal loop.
  const loads = mu.loadedMus;
  if (loads) for (let i = 0; i < loads.length; i++) emitLogicalConsume(scope, loads[i]);
}

export function emitSimReset(scope: object): void {
  const registry = registries.get(scope);
  if (!registry) return;
  const end = registry.nextSequence;
  for (let entry: Installation | null = registry.first; entry && entry.sequence < end; entry = entry.next) {
    if (entry.active) entry.hooks.onSimReset?.();
  }
}
