// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Binding-time diagnostics: load on first gated use, then dispatch synchronously. */
import { isReleased } from '../rv-release-gate';

type Implementation = typeof import('./rv-signal-placement-problems.body');
let implementation: Implementation | undefined;
let loading: Promise<void> | undefined;

/** Also allows headless callers to prepare before enabling the gate for a scene. */
export function loadPlacementSignalProblems(): Promise<void> {
  return loading ??= import('./rv-signal-placement-problems.body').then(module => { implementation = module; });
}

function gated<K extends keyof Implementation>(name: K): Implementation[K] {
  return (function invoke(...args: never[]) {
    if (!isReleased('signals.placementLocal')) return;
    if (!implementation) {
      // Promise reactions preserve call order, including withdrawals during loading.
      void loadPlacementSignalProblems().then(() => invoke(...args));
      return;
    }
    return (implementation[name] as (...args: never[]) => unknown)(...args);
  }) as Implementation[K];
}

export const rememberPlacementSignal = gated('rememberPlacementSignal');
export const forgetPlacementSignal = gated('forgetPlacementSignal');
export const setGlobalSignalTargets = gated('setGlobalSignalTargets');
export const setPlacementInterfaceSignals = gated('setPlacementInterfaceSignals');
export const applyPlacementCollisionSeverity = gated('applyPlacementCollisionSeverity');
export const refreshPlacementSignalProblems = gated('refreshPlacementSignalProblems');
export const reportSignalScopeChange = gated('reportSignalScopeChange');
export const clearSignalScopeChange = gated('clearSignalScopeChange');

/** Interface placeholders and DES lifetime claims are not model declarations. */
export function isSyntheticSignalOwner(path: string): boolean {
  return path.startsWith('__iface__/') || path.startsWith('__des-owner__/') || path.startsWith('__des-rebind__/');
}
