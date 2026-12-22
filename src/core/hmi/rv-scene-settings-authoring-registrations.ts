// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement, lazy, Suspense } from 'react';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';
import { StartLayoutField } from './rv-struct-list-field-descriptors';

// ComponentSection loads with the inspector/settings UI. Install these presentations
// before its first render; loading or replaying a model never needs their registrations.
const SharingField = lazy(() => import('./rv-scene-settings-field-renderer')
  .then(m => ({ default: m.SceneSettingsSharingFieldRenderer })));
function LazySharingField(props: FieldRendererProps) {
  return createElement(Suspense, { fallback: null }, createElement(SharingField, props));
}
fieldRendererRegistry.register({
  componentType: 'SceneSettings', fieldName: 'ShareLockMode', component: LazySharingField, layout: 'value',
});
for (const fieldName of ['StartPanels', 'StartOverlays', 'StartGroups', 'StartAutoFilters']) {
  fieldRendererRegistry.register({ componentType: 'SceneSettings', fieldName, component: StartLayoutField });
}
