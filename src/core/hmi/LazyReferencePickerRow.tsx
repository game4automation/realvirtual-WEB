// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { lazy } from 'react';
import type { ReferencePickerRowProps } from './ReferencePickerRow';
import { LazyPanelBoundary } from './LazyPanelBoundary';

const Picker = lazy(() => import('./ReferencePickerRow').then(module => ({ default: module.ReferencePickerRow })));

/** The reference descriptor stays eager; the picker and candidate walk load on display. */
export function LazyReferencePickerRow(props: ReferencePickerRowProps) {
  return <LazyPanelBoundary label={props.fieldName}><Picker {...props} /></LazyPanelBoundary>;
}
