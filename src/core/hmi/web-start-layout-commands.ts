// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { commandRegistry, type CommandRegistry } from './rv-command-registry';

import { componentActionRegistry } from './rv-component-action-registry';

for (const [id, label] of [['layout.capture', 'Capture current layout'], ['layout.apply', 'Apply now']]) {
  componentActionRegistry.register('WebStartLayout', [{
    id, label, tooltip: 'Applied when the document opens, or with Apply now.',
    command: { id, args: ctx => ({ path: ctx.nodePath }) },
    onClick: ctx => { void commandRegistry.execute(id, { path: ctx.nodePath }, { viewer: ctx.viewer, origin: 'ui' }); },
  }]);
}

export interface LayoutArgs { path?: string; parts?: string[] }
const registered = new WeakSet<CommandRegistry>();
export function ensureWebStartLayoutCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  registry.register<LayoutArgs, unknown>({
    id: 'layout.apply', label: 'Apply start layout', readOnly: false, toolClass: 'edit',
    scope: 'none', available: true, unavailableReason: 'Start layout unavailable', macro: false,
    argsSchema: { path: 'string' },
    impl: () => import('./web-start-layout-command-impl').then(m => m.layoutApply),
  });
  registry.register<LayoutArgs, unknown>({
    id: 'layout.capture', label: 'Capture current layout', readOnly: false, toolClass: 'edit',
    scope: 'none', available: true, unavailableReason: 'Start layout unavailable', macro: false,
    argsSchema: { path: 'string', parts: 'string[]' },
    impl: () => import('./web-start-layout-command-impl').then(m => m.layoutCapture),
  });
}
