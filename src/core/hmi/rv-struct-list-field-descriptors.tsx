// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { lazy } from 'react';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';
import { LazyPanelBoundary } from './LazyPanelBoundary';

// Register fields at startup; fetch their shared authoring UI only when inspected.
const StructList = lazy(() => import('./rv-struct-list-field-renderer').then(module => ({ default: module.StructListRenderer })));
const MUData = lazy(() => import('./rv-struct-list-field-renderer').then(module => ({ default: module.MUDataStructListRenderer })));
const StartLayout = lazy(() => import('./rv-struct-list-field-renderer').then(module => ({ default: module.StartLayoutStructListRenderer })));

function StructListField(props: FieldRendererProps) {
  return <LazyPanelBoundary label={props.fieldName}><StructList {...props} /></LazyPanelBoundary>;
}
function MUDataField(props: FieldRendererProps) {
  return <LazyPanelBoundary label={props.fieldName}><MUData {...props} /></LazyPanelBoundary>;
}
export function StartLayoutField(props: FieldRendererProps) {
  return <LazyPanelBoundary label={props.fieldName}><StartLayout {...props} /></LazyPanelBoundary>;
}

fieldRendererRegistry.register({ componentType: 'MUData', fieldName: 'Fields', component: MUDataField });
fieldRendererRegistry.register({ componentType: 'CollisionShapeSet', fieldName: 'Shapes', component: StructListField });
fieldRendererRegistry.register({ componentType: 'LoadStack', fieldName: 'Colors', component: StructListField });
for (const fieldName of ['Panels', 'Overlays', 'Groups', 'AutoFilters']) {
  fieldRendererRegistry.register({ componentType: 'WebStartLayout', fieldName, component: StartLayoutField });
}

const TextList = lazy(() => import('./rv-text-list-editor').then(module => ({ default: module.TextListField })));
function TextListField(props: FieldRendererProps) {
  return <LazyPanelBoundary label={props.fieldName}><TextList {...props} /></LazyPanelBoundary>;
}
fieldRendererRegistry.register({ componentType: 'Showcase', fieldName: 'TryThis', component: TextListField });
