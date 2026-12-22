// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2510: the registrations the property inspector used to make as a side effect of being
// imported at startup. The panel is a lazy chunk now, but these are read before it ever opens:
// `connection.add` (a command for MCP and macros, and the "Add connection..." component action),
// the SolidCraft / CAD Live command descriptors, and the Zone rule that makes
// `web_component_schema('Zone')` report its code visibility. Thin on purpose (ui-surfaces 10):
// no panel module is imported here.

import { fieldRendererRegistry } from './rv-field-renderer-registry';
import { ensureConnectionActionsRegistered } from './connection-actions';
import { ensureSolidCraftCommandsRegistered } from './solidcraft-command-descriptors';

let installed = false;

/** Idempotent. Called by the lazy inspector host at startup and by the panel body itself. */
export function ensureInspectorBootRegistrations(): void {
  if (installed) return;
  installed = true;
  ensureConnectionActionsRegistered();
  // The SolidCraft / CAD Live descriptors (the panel's CAD Live section registered them): without
  // the private implementation they must answer 'unavailable', not 'unknown' (tier-boundary 6).
  ensureSolidCraftCommandsRegistered();
  // DetectWindow only matters while DetectMode is AtStop.
  fieldRendererRegistry.registerVisibility('Zone', (field, data) =>
    field !== 'DetectWindow' || data.DetectMode === 'AtStop');
}
