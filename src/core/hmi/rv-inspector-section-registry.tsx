// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { lazy, useSyncExternalStore, type ComponentType } from 'react';
import { LazyPanelBoundary } from './LazyPanelBoundary';
import { inspectorSectionsSnapshot, subscribeInspectorSections, type InspectorExtensionProps } from './rv-inspector-section-store';
export { registerInspectorSection, type InspectorExtensionProps } from './rv-inspector-section-store';

const components = new WeakMap<Function, ReturnType<typeof lazy>>();

export function InspectorExtensionSections({ runtimeCopy, ...props }: InspectorExtensionProps & { runtimeCopy?: boolean }) {
  const sections = useSyncExternalStore(subscribeInspectorSections, inspectorSectionsSnapshot, inspectorSectionsSnapshot);
  // A locked inspector displays only core sections.
  if (props.readOnly) return null;
  return <>{sections.filter(entry => entry.owner === props.viewer && (!runtimeCopy || entry.runtimeCopy === true)).map(entry => {
    let Section: ComponentType<InspectorExtensionProps> | undefined = entry.component;
    if (!Section && entry.load) {
      Section = components.get(entry.load);
      if (!Section) { Section = lazy(entry.load); components.set(entry.load, Section as ReturnType<typeof lazy>); }
    }
    return Section ? <LazyPanelBoundary key={entry.id} label="Inspector section" visible={false}><Section {...props} /></LazyPanelBoundary> : null;
  })}</>;
}
