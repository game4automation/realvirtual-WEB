// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { PRESENTATION_FIELDS } from '../engine/rv-scene-settings-fields';
import { PANEL_PRESENTATION_FIELDS, WEB_OPERATOR_PANEL_TYPE } from '../engine/rv-web-operator-panel';
import { isReleased } from '../rv-release-gate';
import { fieldRendererRegistry } from './rv-field-renderer-registry';
import { sectionContentRegistry } from './rv-section-content-registry';

// Keep invalid values visible in a separate note. The inspector's usual
// invalid-value override must never reopen a withheld editor.
for (const [type, fields] of [['SceneSettings', PRESENTATION_FIELDS], [WEB_OPERATOR_PANEL_TYPE, PANEL_PRESENTATION_FIELDS]] as const) {
  fieldRendererRegistry.registerGroupPresentation(type, () => isReleased('hmi.gameView') ? undefined
    : { group: 'Presentation', fields, visible: false });
  sectionContentRegistry.register(type, () => import('./PresentationWarnings'));
}
