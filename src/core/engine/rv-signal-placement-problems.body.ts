// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Placement diagnostics at registration/edit/discovery time, never in the signal scan. */
import { isReleased } from '../rv-release-gate';
import {
  clearProblem, getProblem, reportProblem,
  instanceSignalCollisionProblemId, signalNameCollisionProblemId,
} from '../hmi/problems-store';
import type { SignalStore } from './rv-signal-store';

interface Declaration { runtime: string; local: string; global: boolean; scoped: boolean }
interface PlacementProblems {
  declarations: Map<string, Declaration>;
  globalTargets: Map<object | string, Set<string>>;
  interfaces: Map<object | string, Set<string>>;
  scopedProblems: Set<string>;
}
const states = new WeakMap<SignalStore, PlacementProblems>();
function stateFor(store: SignalStore): PlacementProblems {
  let state = states.get(store);
  if (!state) {
    state = { declarations: new Map(), globalTargets: new Map(), interfaces: new Map(), scopedProblems: new Set() };
    states.set(store, state);
  }
  return state;
}

/** Interface placeholders and DES lifetime claims are not model declarations. */
export function isSyntheticSignalOwner(path: string): boolean {
  return path.startsWith('__iface__/') || path.startsWith('__des-owner__/') || path.startsWith('__des-rebind__/');
}
function modelPaths(store: SignalStore, name: string): string[] {
  return store.registeredPaths(name).filter(path => !isSyntheticSignalOwner(path));
}
function carries(sources: Map<object | string, Set<string>>, name: string): boolean {
  for (const names of sources.values()) if (names.has(name)) return true;
  return false;
}

/** Facts about a model declaration, using its registered (possibly deferred) scope. */
export function rememberPlacementSignal(
  store: SignalStore, path: string, declaration: Declaration,
): void {
  if (!isReleased('signals.placementLocal')) return;
  const state = stateFor(store);
  const previous = state.declarations.get(path);
  state.declarations.set(path, declaration);
  if (previous && previous.local !== declaration.local) refreshScopedName(store, state, previous.local);
  refreshScopedName(store, state, declaration.local);
  // A new raw declaration can also repair another placement's migration notice.
  if (declaration.runtime !== declaration.local) refreshScopedName(store, state, declaration.runtime);
}

/** Release only this path; the rest of the model and other fact sources survive. */
export function forgetPlacementSignal(store: SignalStore, path: string): void {
  if (!isReleased('signals.placementLocal')) return;
  const state = states.get(store);
  const previous = state?.declarations.get(path);
  state?.declarations.delete(path);
  clearSignalScopeChange(path);
  if (state && previous) refreshScopedName(store, state, previous.local);
}

/**
 * Generic global-target facts (no PLC/ST knowledge in Core). Each source replaces
 * only its own names. Call after binding/source changes, and with [] on unbind,
 * model clear, deactivation and dispose. Late facts refresh existing collisions.
 * The store is the lifetime boundary; no targets leak into a reloaded model.
 */
export function setGlobalSignalTargets(
  store: SignalStore, source: object | string, names: Iterable<string>,
): void {
  if (!isReleased('signals.placementLocal')) return;
  const state = stateFor(store);
  const previous = state.globalTargets.get(source);
  replaceNames(state.globalTargets, source, names);
  refreshPlacementSignalProblems(store);
  for (const name of previous ?? []) applyPlacementCollisionSeverity(store, name);
}

/** Discovery snapshot of a connected interface; [] withdraws that source. */
export function setPlacementInterfaceSignals(
  store: SignalStore, source: object | string, names: Iterable<string>,
): void {
  if (!isReleased('signals.placementLocal')) return;
  const state = stateFor(store);
  const previous = state.interfaces.get(source);
  replaceNames(state.interfaces, source, names);
  refreshPlacementSignalProblems(store);
  for (const name of previous ?? []) applyPlacementCollisionSeverity(store, name);
}
function replaceNames(sources: Map<object | string, Set<string>>, source: object | string, names: Iterable<string>): void {
  const next = new Set(names);
  if (next.size) sources.set(source, next);
  else sources.delete(source);
}

/** Keep the existing collision id, owners and wording; change only its severity. */
export function applyPlacementCollisionSeverity(store: SignalStore, name: string): void {
  if (!isReleased('signals.placementLocal')) return;
  const state = states.get(store);
  if (!state) return;
  const owners = modelPaths(store, name);
  if (owners.length < 2) return;
  const global = carries(state.globalTargets, name) || carries(state.interfaces, name)
    || owners.some(path => state.declarations.get(path)?.global === true);
  for (const id of [signalNameCollisionProblemId(name), instanceSignalCollisionProblemId(name)]) {
    const problem = getProblem(id);
    if (problem) reportProblem({ ...problem, severity: global ? 'error' : 'warning' });
  }
}

/** Recheck after a discovery/binding change or the final state of an editor wave. */
export function refreshPlacementSignalProblems(store: SignalStore): void {
  if (!isReleased('signals.placementLocal')) return;
  const state = states.get(store);
  if (!state) return;
  const runtimeNames = new Set<string>();
  for (const names of [...state.globalTargets.values(), ...state.interfaces.values()]) {
    for (const name of names) runtimeNames.add(name);
  }
  const localNames = new Set(state.scopedProblems);
  for (const [path, declaration] of state.declarations) {
    if (store.exactNameForPath(path) !== declaration.runtime) {
      state.declarations.delete(path);
      continue;
    }
    runtimeNames.add(declaration.runtime);
    if (declaration.scoped) localNames.add(declaration.local);
  }
  for (const name of runtimeNames) applyPlacementCollisionSeverity(store, name);
  for (const name of localNames) refreshScopedName(store, state, name);
}

function refreshScopedName(store: SignalStore, state: PlacementProblems, name: string): void {
  const id = `placement-signal-scoped:${name}`;
  const replacements = new Set<string>();
  let nodePath: string | undefined;
  if (carries(state.interfaces, name) && modelPaths(store, name).length === 0) {
    for (const [path, declaration] of state.declarations) {
      if (declaration.scoped && declaration.local === name && store.exactNameForPath(path) === declaration.runtime) {
        replacements.add(declaration.runtime);
        nodePath ??= path;
      }
    }
  }
  if (!replacements.size) {
    clearProblem(id);
    state.scopedProblems.delete(name);
    return;
  }
  state.scopedProblems.add(name);
  reportProblem({
    id, code: 'placement-signal-scoped', severity: 'warning', nodePath,
    title: `Signal "${name}" is now local to a placement`,
    detail: `CONNECT carries "${name}", but no model node registers that name. `
      + `The model now registers: ${[...replacements].sort().map(value => `"${value}"`).join(', ')}. `
      + 'Check the CONNECT bindings or set Global on the model signal.',
  });
}

/** P1: the saved Global field changes, the registered name stays until reload. */
export function reportSignalScopeChange(path: string, runtime: string, afterReload: string): void {
  if (!isReleased('signals.placementLocal')) return;
  if (runtime === afterReload) { clearSignalScopeChange(path); return; }
  reportProblem({
    id: `signal-scope-changed:${path}`, code: 'signal-scope-changed', severity: 'warning', nodePath: path,
    title: 'Signal name changes on reload - check bindings',
    detail: `The current runtime name "${runtime}" stays active until reload. `
      + `After reload the runtime name will be "${afterReload}". Check the bindings before reloading.`,
  });
}
export function clearSignalScopeChange(path: string): void {
  if (isReleased('signals.placementLocal')) clearProblem(`signal-scope-changed:${path}`);
}
