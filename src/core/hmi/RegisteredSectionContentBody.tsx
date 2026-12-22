// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { LazyPanelBoundary } from './LazyPanelBoundary';
import { lazy, useSyncExternalStore } from 'react';
import { sectionContentRegistry, type SectionContentProps } from './rv-section-content-registry';

const components = new WeakMap<object, ReturnType<typeof lazy>>();

/** Mounted only inside an expanded section, independently of field visibility. */
export default function RegisteredSectionContentBody(props: SectionContentProps) {
  useSyncExternalStore(sectionContentRegistry.subscribe, sectionContentRegistry.getSnapshot);
  const entry = sectionContentRegistry.get(props.componentType);
  if (!entry) return null;
  let Content = components.get(entry);
  if (!Content) { Content = lazy(entry.load); components.set(entry, Content); }
  return (
    <LazyPanelBoundary key={props.componentType} label="Section content" visible={false}>
      <Content {...props} onFieldEdit={props.readOnly ? undefined : props.onFieldEdit} />
    </LazyPanelBoundary>
  );
}
