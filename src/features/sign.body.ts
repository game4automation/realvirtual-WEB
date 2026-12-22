// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * sign.body.ts — body of the on-demand Sign feature (plan-2480). Imported ONLY through
 * `sign.register.ts`. Registers the component factory and the Inspector row of the sign
 * ("Choose sign…", FA-5); schema and capabilities are eager
 * (rv-scene-loader.ts) and the inspector metadata of the fields comes from the schema
 * (`rv-odt.json` → `rv-odt.ui.json`), so there is no inline ui-meta to add. The recipe
 * fields stay read-only until the commercial editor registers a writer for `sign`.
 */

import type { RVViewer } from '../core/rv-viewer';
import { registerSignComponent } from '../core/engine/rv-sign';
import { registerSignFieldRenderers } from '../core/hmi/rv-sign-field-renderer';

registerSignComponent();
registerSignFieldRenderers();

//! Activates the Sign feature. Idempotent — everything happened on import.
export function activate(_viewer: RVViewer): void {
  // nothing left to do
}
