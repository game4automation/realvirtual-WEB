// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ComponentType } from 'react';
import type { Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';
import type { ComponentSectionProps } from './rv-component-section';
const baseComponentType = (type: string) => type.replace(/_\d+$/, '');

export interface SectionContentProps {
  nodePath: string;
  /** Runtime selections have a node but deliberately no authored write path. */
  node?: Object3D;
  componentType: string;
  data: Record<string, unknown>;
  viewer: RVViewer | null;
  readOnly: boolean;
  onFieldEdit?: ComponentSectionProps['onFieldEdit'];
}

export type SectionContentLoader = () => Promise<{ default: ComponentType<SectionContentProps> }>;
type Entry = { load: SectionContentLoader };
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let revision = 0;
function changed(): void {
  revision++;
  for (const listener of listeners) listener();
}

export const sectionContentRegistry = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  getSnapshot: () => revision,
  register(componentType: string, load: SectionContentLoader): () => void {
    const type = baseComponentType(componentType);
    const entry: Entry = { load };
    entries.set(type, entry);
    changed();
    return () => { if (entries.get(type) === entry) { entries.delete(type); changed(); } };
  },
  get: (componentType: string): Entry | undefined => entries.get(baseComponentType(componentType)),
};
