// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { lazy, Suspense } from 'react';
import { registerInspectorFieldWriter } from './rv-inspector-field-writer-registry';
import { ensureLibrarySelectorCommandsRegistered } from './library-selector-command-descriptors';
import { isReleased } from '../rv-release-gate';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';

const Editor = lazy(() => import('./rv-robot-tool-socket-field-renderer').then(m => ({ default: m.RobotToolSocketField })));
const TcpPicker = lazy(() => import('./rv-robot-tool-socket-field-renderer').then(m => ({ default: m.ActiveTcpField })));
const Marker = lazy(() => import('./rv-robot-tool-socket-field-renderer').then(m => ({ default: m.ToolTcpField })));
function MarkerField(props: FieldRendererProps) {
  return <Suspense fallback={null}><Marker {...props} /></Suspense>;
}
function ActiveTcpField(props: FieldRendererProps) {
  return <Suspense fallback={null}><TcpPicker {...props} /></Suspense>;
}
function ToolSocketField(props: FieldRendererProps) {
  return <Suspense fallback={null}><Editor {...props} /></Suspense>;
}
let installed = false;
/** Feature activation installs the full row once; community keeps its reference display. */
export function registerRobotToolSocketInspector(): void {
  if (!isReleased('robot.toolSocket')) return;
  if (installed) return;
  installed = true;
  if (isReleased('robot.namedTcps')) {
    ensureLibrarySelectorCommandsRegistered();
    registerInspectorFieldWriter('ToolTcp', 'Default', ({ nodePath }) => ({
      command: 'layout.setDefaultTcp', args: value => ({ path: nodePath, value }),
    }));
    for (const fieldName of ['Name', 'Default'])
      fieldRendererRegistry.register({ componentType: 'ToolTcp', fieldName, component: MarkerField });
    fieldRendererRegistry.registerDefaults('ToolTcp', () => ({ Name: '', Default: false }));
    fieldRendererRegistry.register({ componentType: 'AssetSocket', fieldName: 'ActiveTcp', component: ActiveTcpField });
    fieldRendererRegistry.registerDefaults('AssetSocket', () => ({ ActiveTcp: null }));
  }
  fieldRendererRegistry.register({ componentType: 'RobotIK', fieldName: 'ToolSocket', component: ToolSocketField });
  fieldRendererRegistry.registerDefaults('RobotIK', () => ({ ToolSocket: null }));
}
