// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../rv-viewer';
import type { SignalValue } from '../../interfaces/base-industrial-interface';
import { ensureTestScopeCommandsRegistered } from '../testing/test-scope-command-descriptors';
import { commandRegistry } from './rv-command-registry';

/** Loaded by the first chip gesture, including in viewers without the MCP bridge. */
export function dispatchSignalForce(
  viewer: RVViewer, name: string, action: 'force' | 'toggle' | 'release',
  value: SignalValue | undefined, isCurrent: () => boolean, plcType?: string,
) {
  ensureTestScopeCommandsRegistered();
  const options = { origin: 'ui' as const, viewer, isCurrent };
  if (action === 'release') return commandRegistry.execute('signal.unforce', { name }, options);
  const store = viewer.signalStore!;
  const declared = store.getType(name);
  if (action === 'toggle') {
    const forced = store.isForced(name);
    const current = forced ? store.getForcedValue(name) : store.get(name);
    const bool = /bool/i.test(declared || plcType || '');
    if (typeof current === 'boolean' || (bool && (current === undefined || current === 0 || current === 1))) {
      value = !current;
    } else if (forced) return { ok: true as const };
    else value = current;
  }
  // A CONNECT chip may be the only source of type information before the first sample.
  const args = !declared && plcType ? { name, value, plcType } : { name, value };
  return commandRegistry.execute('signal.force', args, options);
}
