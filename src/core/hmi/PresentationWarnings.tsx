// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { PRESENTATION_FIELDS } from '../engine/rv-scene-settings-fields';
import { PANEL_PRESENTATION_FIELDS } from '../engine/rv-web-operator-panel';
import { isReleased } from '../rv-release-gate';
import { invalidStored } from './rv-field-visibility';
import type { SectionContentProps } from './rv-section-content-registry';

/** Rule 4: keep invalid stored values visible without exposing withheld editors. */
export default function PresentationWarnings({ componentType, data }: SectionContentProps) {
  if (isReleased('hmi.gameView')) return null;
  const type = componentType.replace(/_\d+$/, '');
  const fields = type === 'SceneSettings' ? PRESENTATION_FIELDS : PANEL_PRESENTATION_FIELDS;
  const invalid = fields.filter(field => invalidStored(type, field, data));
  return invalid.length ? <div role="note">Invalid presentation values retained in the document. {
    invalid.map(field => JSON.stringify(data[field])).join(', ')
  }</div> : null;
}
