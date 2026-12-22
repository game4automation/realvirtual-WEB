// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ComponentType } from 'react';
import type { Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';

export interface InspectorExtensionProps {
  viewer: RVViewer;
  node: Object3D;
  readOnly?: boolean;
}

interface Entry {
  id: number;
  owner: object;
  component?: ComponentType<InspectorExtensionProps>;
  load?: () => Promise<{ default: ComponentType<InspectorExtensionProps> }>;
  /** true = the section is safe on a runtime copy (read-only or live per-copy data);
   * default false: hidden on runtime copies (plan-2714 P2). */
  runtimeCopy?: boolean;
}

type Opts = Pick<Entry, 'runtimeCopy'>;
let seq = 0;
let entries: readonly Entry[] = [];
const listeners = new Set<() => void>();
export const inspectorSectionsSnapshot = () => entries;
export const subscribeInspectorSections = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** Open seam: optional feature bodies own registration and exact-reference teardown.
 * Mirrors the lazy inspector entry pattern without importing optional implementations.
 */
export function registerInspectorSection(owner: object, component: ComponentType<InspectorExtensionProps>, options?: Opts): () => void {
  return addEntry({ ...options, id: ++seq, owner, component });
}

function addEntry(entry: Entry): () => void {
  entries = [...entries, entry];
  for (const listener of listeners) listener();
  return () => {
    entries = entries.filter(value => value !== entry);
    for (const listener of listeners) listener();
  };
}

/** Store loaders without importing React or inspector implementations. */
export function registerLazyInspectorSection(owner: object, load: NonNullable<Entry['load']>, options?: Opts): () => void {
  return addEntry({ ...options, id: ++seq, owner, load });
}
