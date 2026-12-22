// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';
import type { FieldCommandWriter } from './rv-field-write-arguments';

export interface InspectorFieldWriterContext { viewer: RVViewer; node: Object3D; nodePath: string }
type Factory = (context: InspectorFieldWriterContext) => FieldCommandWriter | undefined;
const writers = new Map<string, { factory: Factory }>();
const listeners = new Set<() => void>();
let version = 0;
function changed(): void { version++; for (const listener of listeners) listener(); }
export function getInspectorFieldWritersVersion(): number { return version; }
export function subscribeInspectorFieldWriters(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function registerInspectorFieldWriter(type: string, field: string, factory: Factory): () => void {
  const key = `${type}.${field}`;
  const entry = { factory };
  writers.set(key, entry); changed();
  return () => { if (writers.get(key) === entry) { writers.delete(key); changed(); } };
}
export function getInspectorFieldWriter(type: string, field: string, context: InspectorFieldWriterContext): FieldCommandWriter | undefined {
  return writers.get(`${type}.${field}`)?.factory(context);
}
