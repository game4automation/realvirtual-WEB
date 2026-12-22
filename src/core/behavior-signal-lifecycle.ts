// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Type-only boundary: synchronous bookkeeping stays in BehaviorManager, while
// the optional removal implementation belongs to the lazy feature that needs it.
import type { Object3D } from 'three';
import type { BindContextHost } from './behavior-runtime';

export interface GeneratedSignalBind {
  /** Synthetic `Signals` container this bind materialised (if any) — its
   *  NodeRegistry entries are unregistered on dispose to avoid a registry leak. */
  signalsContainer?: Object3D;
  /** This bind created the container; failure rollback must not unregister a reused one. */
  createdSignalsContainer?: boolean;
  signalNodes?: Object3D[];
  signalDeclarations?: { root: Object3D; keys: string[] };
}

export interface GeneratedSignalState {
  host: BindContextHost | null;
  signals: WeakMap<Object3D, { users: number; name: string; path: string }>;
  containers: WeakSet<Object3D>;
  refresh(): void;
}

/** `unused` contains only this bind's generated leaves whose user count reached
 * zero. Failed-bind rollback stays entirely in the synchronous manager. */
export type GeneratedSignalRemover = ((
  bind: GeneratedSignalBind, unused: readonly Object3D[], state: GeneratedSignalState,
) => void) & { readonly removeOnDispose?: boolean };

declare const generatedSignalRemovalBrand: unique symbol;
/** Opaque core capability, branded at the type level only. The lazy core remover
 * module constructs it; it is not a runtime security boundary (plugins are
 * trusted in-process code). */
export interface GeneratedSignalRemoval {
  readonly [generatedSignalRemovalBrand]: true;
}
