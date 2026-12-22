// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Object3D } from 'three';
import { vi } from 'vitest';
import type { PluginContext } from '../../src/core/rv-plugin-context';
import { CommandRegistry, type CommandImpl } from '../../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../../src/core/rv-viewer';
import { setProblemsPanelClosedByUser } from '../../src/core/hmi/problems-store';

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
export function applyFixture(config: Record<string, unknown> = {}) {
  // Browser test files share localStorage: start from "the user has not closed Problems".
  setProblemsPanelClosedByUser(false);
  const root = new Object3D();
  root.userData.realvirtual = { WebStartLayout: { Mode: 'commissioning', ...config } };
  const calls: { id: string; args: any }[] = [];
  const registry = new CommandRegistry();
  let before: (id: string) => Promise<void> = async () => {};
  const state: Record<string, any> = {};
  for (const id of ['workspace.setMode', 'ui.panel', 'ui.panel.open', 'ui.panel.close', 'camera.setPose',
    'group.isolate', 'group.setVisible', 'view.autoFilter', 'view.overlay', 'view.renderMode', 'sim.speedOverride', 'sim.playPause']) {
    registry.register({ id, label: id, readOnly: false, toolClass: 'edit', argsSchema: {}, scope: 'none', available: true, unavailableReason: '',
      impl: async () => ({ enabled: () => true, async run(_ctx, args: any) {
        calls.push({ id, args }); state[id] = args; await before(id);
        return id === 'workspace.setMode' ? { mode: args.mode } : {};
      } } as CommandImpl<any, unknown>) });
  }
  const context = {
    documentOpenId: 1, documentRoot: () => root, modes: { active: 'hmi' }, startLayoutEditorExplicit: false,
    nodes: { getPathForNode: () => 'Cell', getAddressForNode: () => '#cell' },
    resolveReference: () => null, panelOpenerFeatures: (): string[] => [], ensureFeature: vi.fn(async () => {}),
    executeLayoutCommand: (id: string, args: unknown, signal?: AbortSignal) => registry.execute(id, args, { viewer: {} as RVViewer, origin: 'ui', signal }),
  };
  return { root, calls, state, context, setBefore(fn: typeof before) { before = fn; },
    applyContext: context as unknown as PluginContext };
}
