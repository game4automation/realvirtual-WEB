// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { lazy, Suspense } from 'react';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';
// Keep the shared reference-picker descriptor available with field registration.
// Its authoring implementation remains behind the descriptor's demand boundary.
import './LazyReferencePickerRow';
import { getSchemaDefaults } from '../engine/rv-component-registry';

// Inspector presentation loads only when displayed; registration stays synchronous.
const RobotRenderer = lazy(() => import('./rv-ik-path-field-renderer.body').then(m => ({ default: m.IKPathRobotRenderer })));
const TargetsRenderer = lazy(() => import('./rv-ik-path-field-renderer.body').then(m => ({ default: m.IKPathTargetsRenderer })));
const NumericRenderer = lazy(() => import('./rv-robot-field-editors').then(m => ({ default: m.RobotNumericField })));
function IKPathRobotRenderer(props: FieldRendererProps) { return <Suspense fallback={null}><RobotRenderer {...props} /></Suspense>; }
function IKPathTargetsRenderer(props: FieldRendererProps) { return <Suspense fallback={null}><TargetsRenderer {...props} /></Suspense>; }
function RobotNumericField(props: FieldRendererProps) { return <Suspense fallback={null}><NumericRenderer {...props} /></Suspense>; }
const HomeJointsRenderer = lazy(() => import('./rv-robot-home-field-renderer').then(m => ({ default: m.RobotHomeJointsField })));
function RobotHomeJointsField(props: FieldRendererProps) { return <Suspense fallback={null}><HomeJointsRenderer {...props} /></Suspense>; }

// ── Self-registration ──
fieldRendererRegistry.register({ componentType: 'IKPath', fieldName: 'RobotIK', component: IKPathRobotRenderer });
fieldRendererRegistry.register({
  componentType: 'IKPath',
  fieldName: 'Path',
  component: IKPathTargetsRenderer,
});

// Schema values stay data-only at startup; standard editor implementations load on display.
for (const type of ['RobotIK', 'IKPath', 'IKTarget']) {
  fieldRendererRegistry.registerDefaults(type, () => ({ ...getSchemaDefaults(type),
    ...(type === 'IKPath' ? { RobotIK: null } : type === 'RobotIK' ? { TCP: null } : { gripTarget: null }),
  }));
}
// TCP is a schema-declared node reference and uses the inspector's generic
// picker route, including empty references and the shared read-only gates.
fieldRendererRegistry.register({ componentType: 'RobotIK', fieldName: 'ToolOffset', component: RobotNumericField });
fieldRendererRegistry.register({ componentType: 'RobotIK', fieldName: 'HomeJoints', component: RobotHomeJointsField, layout: 'value' });
fieldRendererRegistry.register({ componentType: 'IKTarget', fieldName: 'AxisPos', component: RobotNumericField });
