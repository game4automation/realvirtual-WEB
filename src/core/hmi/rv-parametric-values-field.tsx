// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { lazy, Suspense } from 'react';
import type { Object3D } from 'three';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';

const Editor = lazy(() => import('./rv-parametric-values-editor'));
function ParametricValuesField(props: FieldRendererProps) {
  return <Suspense fallback={null}><Editor {...props} /></Suspense>;
}
fieldRendererRegistry.register({ componentType: 'ParametricComponent', fieldName: 'Values', component: ParametricValuesField });

/** The planner's own lookup (duck-typed: core never imports the plugin). */
export interface PlacedAncestorLookup {
  findPlacedAncestor?(node: Object3D): { id: string; root: Object3D } | null;
}
