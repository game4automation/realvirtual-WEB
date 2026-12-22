// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Component, lazy, Suspense, type ReactNode } from 'react';
import { WEB_OPERATOR_PANEL_TYPE, PANEL_PRESENTATION_FIELDS } from '../engine/rv-web-operator-panel';
import { PRESENTATION_FIELDS } from '../engine/rv-scene-settings-fields';
import { isReleased } from '../rv-release-gate';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';

const ConfigField = lazy(() => import('./operator-devices/WebOperatorPanelHost')
  .then((m) => ({ default: m.WebOperatorPanelConfigField })));

class FieldBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } { return { failed: true }; }
  componentDidCatch(error: Error): void {
    console.warn('[WebOperatorPanel] editor failed to load:', error);
  }
  render(): ReactNode {
    return this.state.failed
      ? <span role="alert">Operator panel editor could not be loaded.</span>
      : this.props.children;
  }
}

/** Registered at startup; the feature is imported only when this field is opened. */
export function LazyWebOperatorPanelConfigField(props: FieldRendererProps) {
  return (
    <FieldBoundary>
      <Suspense fallback={<span>Loading operator panel editor…</span>}>
        <ConfigField {...props} />
      </Suspense>
    </FieldBoundary>
  );
}

for (const [type, fields] of [['SceneSettings', PRESENTATION_FIELDS], [WEB_OPERATOR_PANEL_TYPE, PANEL_PRESENTATION_FIELDS]] as const) {
  const appliesTo = (field: string) => (fields as readonly string[]).includes(field);
  fieldRendererRegistry.registerVisibility(type, Object.assign(
    (field: string) => !appliesTo(field) || isReleased('hmi.gameView'), { appliesTo },
  ));
}
fieldRendererRegistry.registerDefaults(WEB_OPERATOR_PANEL_TYPE, () => isReleased('hmi.gameView')
  ? { Placement: 'Window', Area: 'bottom-right', ShowOn: 'All' } : {});

fieldRendererRegistry.register({
  componentType: WEB_OPERATOR_PANEL_TYPE,
  fieldName: 'Config',
  component: LazyWebOperatorPanelConfigField,
});
