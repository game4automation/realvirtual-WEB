// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { lazy } from 'react';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';
import { sectionContentRegistry } from './rv-section-content-registry';
import { LazyPanelBoundary } from './LazyPanelBoundary';
import { getFieldDescriptor } from '../engine/rv-component-registry';

let installed = false;
/** Loaded with the component feature; editor bodies still wait for an expanded inspector. */
export function registerExternalAxisInspector(): void {
  if (installed) return;
  installed = true;
  const Editor = lazy(() => import('./rv-external-axis-field-renderer'));
  const Field = (props: FieldRendererProps) => <LazyPanelBoundary label="External axis editor" visible><Editor {...props} /></LazyPanelBoundary>;
  fieldRendererRegistry.register({ componentType: 'ExternalAxis', fieldName: 'Robot', component: Field });
  fieldRendererRegistry.registerDefaults('ExternalAxis', () => ({ Role: getFieldDescriptor('ExternalAxis', 'Role')?.default }));
  for (const [componentType, fields] of [
    ['RobotIK', ['ExternalAxisTravelWeight', 'ExternalAxisJointReserveWeight', 'ExternalAxisOffsetWeight', 'ExternalAxisPreferredOffset']],
    ['IKTarget', ['ExternalAxisMode', 'ExternalAxisPos']],
  ] as const) {
    for (const fieldName of fields) fieldRendererRegistry.register({ componentType, fieldName, component: Field,
      layout: fieldName === 'ExternalAxisPos' ? undefined : 'value' });
  }
  sectionContentRegistry.register('ExternalAxis', () => import('./rv-external-axis-section'));
  sectionContentRegistry.register('RobotIK', () => import('./rv-external-axis-robot-section'));
}
