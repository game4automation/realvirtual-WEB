// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-robot-own-program.ts — "does this robot have a program of its own?" and the sample
 * state of `IKPath.Role = Sample` (plan-2585 F6, LOP #661). On demand only: installed with
 * the robot tools feature (RobotTools `sampleState` / `sampleAutoStart` / `setSampleActive`).
 *
 * A robot's own program is an IKPath with `Role != Sample` and at least one point whose
 * effective robot is this robot, OR whatever a registered provider reports (the PLC feature
 * registers MotionGroups). Providers register through an open registry
 * (`registerOwnProgramProvider`), never a list in core (plugins 10, tier-boundary 5).
 *
 * The sample state is DERIVED, never stored (node-identity 14): `inactive` while an own
 * program exists, `active` otherwise, `enabled` when the session switch
 * (`ik.path.setSampleActive`, not saved, not undoable) overrides the derivation. The result
 * is cached per path and invalidated by events (`invalidateSamples`), never recomputed per
 * frame.
 */

import type { NodeRegistry } from './rv-node-registry';
import type { RVRobotIK } from './rv-robot-ik';
import type { RVIKPath } from './rv-ik-path';
import type { SamplePort, SampleState } from './rv-robot-tools-types';

export type OwnProgramProvider = (registry: NodeRegistry, robot: RVRobotIK) => boolean;
export type { SampleState };

const providers = new Set<OwnProgramProvider>();
const listeners = new Set<() => void>();
/** Session switch per sample path (`ik.path.setSampleActive`); absent = derived. */
const sessionActive = new WeakMap<RVIKPath, boolean>();
/** Cache per path: the derived state and the generation it was computed in. */
const cache = new WeakMap<RVIKPath, { state: SampleState; generation: number }>();
let generation = 0;

/** The default provider: an own IKPath (Role != Sample, >= 1 point) of this robot. */
function ownIkPath(registry: NodeRegistry, robot: RVRobotIK): boolean {
  for (const { instance } of registry.getAll<RVIKPath>('IKPath')) {
    if (instance.Role !== 'Sample' && instance.targets.length > 0 && instance.robot === robot) return true;
  }
  return false;
}

/** True when `robot` has a program of its own in the document (default provider + registered ones). */
export function robotHasOwnProgram(registry: NodeRegistry, robot: RVRobotIK): boolean {
  if (ownIkPath(registry, robot)) return true;
  for (const provider of providers) if (provider(registry, robot)) return true;
  return false;
}

/** Registers a provider of "own program" (e.g. MotionGroups); the returned function unregisters it. Both invalidate. */
export function registerOwnProgramProvider(provider: OwnProgramProvider): () => void {
  providers.add(provider);
  invalidateSamples();
  return () => { if (providers.delete(provider)) invalidateSamples(); };
}

/** Drops every cached sample state and tells the listeners (the displacement check). */
export function invalidateSamples(): void {
  generation++;
  for (const listener of listeners) listener();
}

/** Called after every invalidation. */
export function onSamplesInvalidated(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The live state of a sample path, null for `Role != Sample` or without registry/robot. */
export function sampleStateOf(registry: NodeRegistry | null, path: RVIKPath): SampleState | null {
  if (path.Role !== 'Sample') return null;
  const forced = sessionActive.get(path);
  if (forced === true) return 'enabled';
  const cached = cache.get(path);
  if (cached && cached.generation === generation && forced === undefined) return cached.state;
  const robot = path.robot;
  const state: SampleState = forced === false || (registry && robot && robotHasOwnProgram(registry, robot)) ? 'inactive' : 'active';
  if (forced === undefined) cache.set(path, { state, generation });
  return state;
}

/** Session switch (`ik.path.setSampleActive`): true = run and draw despite an own program; false = back to derived. */
export function setSampleActive(path: RVIKPath, active: boolean): void {
  if (active) sessionActive.set(path, true); else sessionActive.delete(path);
  invalidateSamples();
}

/** True when the session switch of `path` is on. */
export function sampleSwitchedOn(path: RVIKPath): boolean { return sessionActive.get(path) === true; }

/** The RobotTools `sample` port over one document registry (installed by the robot tools feature). */
export function createSamplePort(registry: () => NodeRegistry | null): SamplePort {
  return {
    state: path => sampleStateOf(registry(), path),
    autoStart: path => sampleStateOf(registry(), path) !== 'inactive',
    set: setSampleActive,
    invalidate: invalidateSamples,
  };
}

/**
 * Displacement (gate R2 finding 3): after every invalidation (one microtask later, so a burst
 * of events is one pass) a sample that turned inactive ends a run it STARTED BY ITSELF
 * (`autoStarted`: StartPath / SignalStart, kept across loop restarts and the rail wait) through
 * the ordinary cancel path; a run started explicitly (ik.path.run, LogicStep, StartNextPath,
 * the session switch) keeps running. Returns the unsubscribe.
 */
export function watchSampleDisplacement(registry: () => NodeRegistry | null): () => void {
  let queued = false, alive = true;
  const check = (): void => {
    queued = false;
    const reg = registry();
    if (!alive || !reg) return;
    for (const { instance: path } of reg.getAll<RVIKPath>('IKPath')) {
      if (path.Role !== 'Sample' || !path.autoStarted || sampleStateOf(reg, path) !== 'inactive') continue;
      path.cancelWithReason('ik-path-sample-yielded: the robot has a program of its own; the sample path stopped');
    }
  };
  const off = onSamplesInvalidated(() => { if (!queued) { queued = true; queueMicrotask(check); } });
  return () => { alive = false; off(); };
}

/** TEST ONLY: drop providers, switches and listeners. */
export function resetOwnProgramForTests(): void {
  providers.clear(); listeners.clear(); generation++;
}
