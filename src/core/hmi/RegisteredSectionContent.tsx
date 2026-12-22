// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { lazy } from 'react';
import { LazyPanelBoundary } from './LazyPanelBoundary';
import type { SectionContentProps } from './rv-section-content-registry';

const Content = lazy(() => import('./RegisteredSectionContentBody'));

/** Mounted only inside an expanded section, independently of field visibility. */
export function RegisteredSectionContent(props: SectionContentProps) {
  return <LazyPanelBoundary label="Section content" visible={false}><Content {...props} /></LazyPanelBoundary>;
}
