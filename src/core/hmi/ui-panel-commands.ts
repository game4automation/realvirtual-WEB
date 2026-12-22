// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandRegistry } from './rv-command-registry';
import { ensureWebStartLayoutCommandsRegistered } from './web-start-layout-commands';

export interface UiPanelArgs { panelId: string; rect?: number[]; pos?: number[]; collapsed?: boolean }
export interface UiPanelOpenArgs { panelId: string; target?: string }

const registered = new WeakSet<CommandRegistry>();
export function ensureUiPanelCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  ensureWebStartLayoutCommandsRegistered(registry);
  if (registered.has(registry)) return;
  registered.add(registry);
  registry.register<UiPanelArgs, unknown>({
    id: 'ui.panel', label: 'Arrange panel', readOnly: false,
    scope: 'none', available: true, unavailableReason: 'Panel unavailable',
    argsSchema: { panelId: 'string', rect: 'number[]', pos: 'number[]', collapsed: 'boolean' },
    impl: () => import('./ui-panel-command-impl').then(m => m.uiPanel),
  });
  registry.register<never, unknown>({
    id: 'ui.panel.list', label: 'List panels', readOnly: true,
    scope: 'none', available: true, unavailableReason: 'Panel unavailable', argsSchema: {},
    impl: () => import('./ui-panel-command-impl').then(m => m.uiPanelList),
  });
  // ui.panel.toggle (plan-2578 W2/W3) is the command behind every window toggle;
  // with ui.panel.close it is the command behind every window X. Same class as
  // ui.panel.open (commands-mcp 7); none of the three is a history step
  // (commands-mcp 3). `target` addresses the instance of a context window, for
  // ui.panel.close too (W3).
  for (const [id, label, which] of [['ui.panel.open', 'Open panel', 'open'], ['ui.panel.close', 'Close panel', 'close'], ['ui.panel.toggle', 'Toggle panel', 'toggle']] as const) {
    registry.register<UiPanelOpenArgs, unknown>({
      id, label, readOnly: false, toolClass: 'edit',
      scope: 'none', available: true, unavailableReason: 'Panel unavailable',
      argsSchema: { panelId: 'string', target: 'string' },
      impl: () => import('./ui-panel-command-impl').then(m => (which === 'open' ? m.uiPanelOpen : which === 'close' ? m.uiPanelClose : m.uiPanelToggle)),
    });
  }
}
