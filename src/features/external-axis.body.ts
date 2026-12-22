// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import '../core/engine/rv-external-axis';
import { externalAxisHooks } from '../core/engine/rv-external-axis-link';

//! Activates ExternalAxis. Idempotent — everything happened on import.
export async function activate(_viewer: RVViewer): Promise<void> {
  // The engine feature also runs in Node; browser authoring and React stay behind chunk boundaries.
  if (typeof document === 'undefined') return;
  const [inspector, edit] = await Promise.all([
    import('../core/hmi/rv-external-axis-inspector-registration'),
    import('../core/hmi/rv-ik-target-edit-external'),
  ]);
  inspector.registerExternalAxisInspector();
  const hooks = externalAxisHooks();
  if (hooks) hooks.targetEdit = edit.targetEdit;
}
