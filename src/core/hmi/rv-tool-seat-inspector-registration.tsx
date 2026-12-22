// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { lazy, Suspense } from 'react';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';
import { getSchemaDefaults } from '../engine/rv-component-registry';

const Picker = lazy(() => import('./rv-robot-field-editors').then(m => ({ default: m.RobotReferenceField })));
function ReferenceField(props: FieldRendererProps) {
  return <Suspense fallback={null}><Picker {...props} /></Suspense>;
}
let installed = false;
export function registerToolSeatInspector(): void {
  if (installed) return;
  installed = true;
  // Numbers, enums and slots use the schema-driven standard rows. Only ordinary
  // component references need their registered standard picker presentation.
  fieldRendererRegistry.registerDefaults('ToolSeat', () => getSchemaDefaults('ToolSeat'));
  for (const [componentType, fields] of [['ToolSeat', ['Robot']], ['IKTarget', ['ToolSeat', 'ExpectedTool']]] as const) {
    for (const fieldName of fields) fieldRendererRegistry.register({ componentType, fieldName, component: ReferenceField });
  }
  fieldRendererRegistry.registerVisibility('IKTarget', (field, data) => field !== 'ToolSeat' || (data.ToolChange ?? 'None') !== 'None');
}
registerToolSeatInspector();
