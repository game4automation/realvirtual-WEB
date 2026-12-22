// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { lazy } from 'react';
import { fieldRendererRegistry } from '@rv/core/hmi/rv-field-renderer-registry';
import { YARD_FIELDS, yardFieldEntries, readYardFields } from './yard-fields';
import { composeYard, defaultVehiclesFor, SIZE_MAX } from './yard-compose';

/** Register behind the model import; the shared Inspector gains no eager code. */
export function registerYardInspector(): void {
  const renderer = lazy(() => import('./yard-inspector-renderer'));
  const families = Object.entries(YARD_FIELDS).filter(([, def]) => def.family);
  for (const [fieldName] of families) {
    fieldRendererRegistry.register({ componentType: 'PalletYard', fieldName, component: renderer });
  }
  // The Inspector deliberately bypasses visibility filters for invalid stored
  // scalars. Route those through the family too, so they do not get two rows.
  for (const [fieldName, def] of yardFieldEntries(composeYard(SIZE_MAX))) {
    if (def.family) fieldRendererRegistry.register({ componentType: 'PalletYard', fieldName, component: renderer });
  }
  for (const [fieldName, def] of Object.entries(YARD_FIELDS)) {
    if (!def.family && def.effect !== 'live') {
      fieldRendererRegistry.register({ componentType: 'PalletYard', fieldName, component: renderer });
    }
  }
  fieldRendererRegistry.registerDefaults('PalletYard', data => Object.fromEntries(
    Object.entries(YARD_FIELDS).map(([name, def]) => [name, def.family ? {}
      : name === 'VehicleCount' ? defaultVehiclesFor(readYardFields(data).Size) : def.schema.default])));
  // Family rows own the presentation of their leaves, including dormant values.
  fieldRendererRegistry.registerVisibility('PalletYard', field => !families.some(([name]) => field.startsWith(`${name}.`)));
}
