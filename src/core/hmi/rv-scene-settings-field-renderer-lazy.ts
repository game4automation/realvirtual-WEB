// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The start-path half of the `SceneSettings.fixedTimeStepHz` inspector row
 * (plan-2330): registers a lazy wrapper, the control itself
 * (`rv-scene-settings-field-renderer.tsx`) loads when a row first renders.
 */

import { createElement, lazy, Suspense } from 'react';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';

const StepField = lazy(() => import('./rv-scene-settings-field-renderer')
  .then((m) => ({ default: m.SceneSettingsStepFieldRenderer })));

function LazySceneSettingsStepField(props: FieldRendererProps) {
  return createElement(Suspense, { fallback: null }, createElement(StepField, props));
}

fieldRendererRegistry.register({
  componentType: 'SceneSettings', fieldName: 'fixedTimeStepHz', component: LazySceneSettingsStepField,
});

const CollisionPairsField = lazy(() => import('./rv-scene-settings-field-renderer')
  .then(m => ({ default: m.SceneSettingsCollisionPairsFieldRenderer })));
const CollisionToleranceField = lazy(() => import('./rv-scene-settings-field-renderer')
  .then(m => ({ default: m.SceneSettingsCollisionToleranceFieldRenderer })));

function LazyCollisionPairsField(props: FieldRendererProps) {
  return createElement(Suspense, { fallback: null }, createElement(CollisionPairsField, props));
}
function LazyCollisionToleranceField(props: FieldRendererProps) {
  return createElement(Suspense, { fallback: null }, createElement(CollisionToleranceField, props));
}
fieldRendererRegistry.register({
  componentType: 'SceneSettings', fieldName: 'collisionPairs', component: LazyCollisionPairsField, layout: 'value',
});
for (const fieldName of ['collisionStartToleranceMm', 'collisionStartToleranceDeg']) {
  fieldRendererRegistry.register({
    componentType: 'SceneSettings', fieldName, component: LazyCollisionToleranceField, layout: 'value',
  });
}
