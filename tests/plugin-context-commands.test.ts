// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2706 F3 — `PluginContext.commands.register` on a REAL viewer (RVViewer.create).
 *
 * The plugin pattern (D11): keep the context from init, register there, and call the same helper
 * again in onActivate and, for mode-scoped plugins, onModeActivate. Release by owner:
 * user deactivation parks the plugin's commands (place in list() kept, D8); removePlugin and the
 * plugin dispose at viewer end release them for good and drop their places (D10) — the viewer end
 * emits no 'removed' event and must work even when the plugin's own dispose throws. Ownerless
 * commands stay installation-wide, and so do the plugin's commands across a model change (D5).
 */

import { Object3D } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { commandRegistry, type CommandDescriptor } from '../src/core/hmi/rv-command-registry';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import type { RVViewer } from '../src/core/rv-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';

const BEFORE = 'p2706.core.before', AFTER = 'p2706.core.after', OWNED = 'p2706.owned';

function descriptor(id: string, label = id): CommandDescriptor {
  return {
    id, label, readOnly: true, scope: 'none', available: true, unavailableReason: '', argsSchema: {},
    impl: () => Promise.resolve(null),
  } as unknown as CommandDescriptor;
}

/** Keep the context from init and reuse the registration helper in the activation hooks. */
function ownerPlugin(id: string, extra: Partial<RVViewerPlugin> = {}): RVViewerPlugin & { registrations: number } {
  let ctx: PluginContext | undefined;
  const plugin = {
    id,
    registrations: 0,
    init(_viewer: unknown, context?: PluginContext) { ctx = context; registerCommands(); },
    onActivate() { registerCommands(); },
    onModeActivate: extra.modes ? registerCommands : undefined,
    ...extra,
  };
  function registerCommands(): void {
    plugin.registrations++;
    ctx!.commands.register(descriptor(OWNED));
  }
  return plugin as unknown as RVViewerPlugin & { registrations: number };
}

const ours = (): string[] => commandRegistry.list().map((d) => d.id).filter((id) => id.startsWith('p2706.'));

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) { try { c(); } catch { /* teardown */ } }
  vi.restoreAllMocks();
});

async function viewerWithCore(): Promise<TestViewerHandle> {
  const handle = await createTestViewer('webgl', { desRunner: false });
  cleanups.push(() => handle.dispose());
  cleanups.push(commandRegistry.register(descriptor(BEFORE)));
  return handle;
}

describe('PluginContext.commands (plan-2706)', () => {
  it('first install: registration in init is visible at once, without onActivate', async () => {
    const { viewer } = await viewerWithCore();
    const plugin = ownerPlugin('p2706-install');
    viewer.use(plugin);
    expect(plugin.registrations).toBe(1);
    expect(commandRegistry.get(OWNED)).toBeDefined();
    viewer.removePlugin(plugin.id);
  });

  it('off/on: the command leaves on user deactivation and returns at its own place via onActivate', async () => {
    const { viewer } = await viewerWithCore();
    const plugin = ownerPlugin('p2706-toggle');
    viewer.use(plugin);
    cleanups.push(commandRegistry.register(descriptor(AFTER)));
    expect(ours()).toEqual([BEFORE, OWNED, AFTER]);
    viewer.setPluginUserEnabled(plugin.id, false);
    expect(commandRegistry.get(OWNED)).toBeUndefined();
    expect(ours()).toEqual([BEFORE, AFTER]);
    viewer.setPluginUserEnabled(plugin.id, true);
    expect(plugin.registrations).toBe(2);
    expect(ours()).toEqual([BEFORE, OWNED, AFTER]);
    viewer.removePlugin(plugin.id);
  });

  it('off/on outside the plugin mode: onModeActivate restores the command at its parked place', async () => {
    const { viewer } = await viewerWithCore();
    viewer.modes.register({ id: 'p2706-mode-a', label: 'A' }).register({ id: 'p2706-mode-b', label: 'B' });
    expect(await viewer.modes.setModeAsync('p2706-mode-a')).toBe(true);
    const plugin = ownerPlugin('p2706-mode', { modes: ['p2706-mode-a'] });
    const activate = vi.spyOn(plugin, 'onActivate');
    viewer.use(plugin);
    cleanups.push(commandRegistry.register(descriptor(AFTER)));
    expect(ours()).toEqual([BEFORE, OWNED, AFTER]);
    viewer.setPluginUserEnabled(plugin.id, false);
    expect(ours()).toEqual([BEFORE, AFTER]);
    expect(await viewer.modes.setModeAsync('p2706-mode-b')).toBe(true);
    viewer.setPluginUserEnabled(plugin.id, true);
    expect(activate).not.toHaveBeenCalled();
    expect(ours()).toEqual([BEFORE, AFTER]);
    expect(await viewer.modes.setModeAsync('p2706-mode-a')).toBe(true);
    expect(activate).not.toHaveBeenCalled();
    expect(ours()).toEqual([BEFORE, OWNED, AFTER]);
    viewer.removePlugin(plugin.id);
  });

  it('off/on with an onDeactivate hook parks the same way', async () => {
    const { viewer } = await viewerWithCore();
    const plugin = ownerPlugin('p2706-toggle-hook', { onDeactivate() {} });
    viewer.use(plugin);
    cleanups.push(commandRegistry.register(descriptor(AFTER)));
    viewer.setPluginUserEnabled(plugin.id, false);
    expect(ours()).toEqual([BEFORE, AFTER]);
    viewer.setPluginUserEnabled(plugin.id, true);
    expect(ours()).toEqual([BEFORE, OWNED, AFTER]);
    viewer.removePlugin(plugin.id);
  });

  it('removePlugin releases for good: a new install registers at the end', async () => {
    const { viewer } = await viewerWithCore();
    const plugin = ownerPlugin('p2706-remove');
    viewer.use(plugin);
    cleanups.push(commandRegistry.register(descriptor(AFTER)));
    viewer.removePlugin(plugin.id);
    expect(commandRegistry.get(OWNED)).toBeUndefined();
    expect(ours()).toEqual([BEFORE, AFTER]);
    viewer.use(ownerPlugin('p2706-remove'));
    expect(ours()).toEqual([BEFORE, AFTER, OWNED]);
    viewer.removePlugin('p2706-remove');
  });

  it('removePlugin of a switched-off plugin drops the parked place', async () => {
    const { viewer } = await viewerWithCore();
    const plugin = ownerPlugin('p2706-remove-off');
    viewer.use(plugin);
    cleanups.push(commandRegistry.register(descriptor(AFTER)));
    viewer.setPluginUserEnabled(plugin.id, false);
    viewer.removePlugin(plugin.id);
    viewer.use(ownerPlugin('p2706-remove-off'));
    expect(ours()).toEqual([BEFORE, AFTER, OWNED]);
    viewer.removePlugin('p2706-remove-off');
  });

  it.each([
    ['a plain plugin', {}],
    ['a plugin whose dispose throws', { dispose() { throw new Error('p2706 dispose boom'); } }],
  ])('viewer end without a removed event releases %s; ownerless commands stay', async (_what, extra) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const handle = await viewerWithCore();
    const plugin = ownerPlugin('p2706-shutdown', extra);
    const removed = vi.fn();
    handle.viewer.on('plugins-changed', (e) => { if (e.kind === 'removed') removed(e.id); });
    handle.viewer.use(plugin);
    cleanups.push(commandRegistry.register(descriptor(AFTER)));
    expect(ours()).toEqual([BEFORE, OWNED, AFTER]);
    handle.dispose();
    expect(removed).not.toHaveBeenCalled();
    expect(commandRegistry.get(OWNED)).toBeUndefined();
    expect(commandRegistry.get(BEFORE)).toBeDefined();
    // The place is gone as well: a later registration of the id goes to the end.
    cleanups.push(commandRegistry.register(descriptor(OWNED)));
    expect(ours()).toEqual([BEFORE, AFTER, OWNED]);
  });

  it('viewer end while the plugin is switched off drops the parked place', async () => {
    const handle = await viewerWithCore();
    const plugin = ownerPlugin('p2706-shutdown-off');
    handle.viewer.use(plugin);
    cleanups.push(commandRegistry.register(descriptor(AFTER)));
    expect(ours()).toEqual([BEFORE, OWNED, AFTER]);
    handle.viewer.setPluginUserEnabled(plugin.id, false);
    expect(ours()).toEqual([BEFORE, AFTER]);
    handle.dispose();
    cleanups.push(commandRegistry.register(descriptor(OWNED)));
    expect(ours()).toEqual([BEFORE, AFTER, OWNED]);
  });

  describe('a released context refuses late registrations (plan-2706 B.1 #1)', () => {
    // Outside the 'p2706.' prefix so a leak in a red run cannot disturb ours() elsewhere.
    const LATE = 'p2706x.late';
    /** ownerPlugin that keeps its context, as an async continuation of the plugin would use it. */
    function keeper(id: string, extra: Partial<RVViewerPlugin> = {}) {
      let ctx: PluginContext | undefined;
      const plugin = ownerPlugin(id, extra);
      const init = plugin.init!.bind(plugin);
      plugin.init = (viewer: RVViewer, context?: PluginContext) => { ctx = context; init(viewer, context); };
      cleanups.push(() => { commandRegistry.releaseOwner(id); });
      return { plugin, late: (cmd = LATE) => ctx!.commands.register(descriptor(cmd)) };
    }

    it('switched off: a late registration stays invisible, also of a parked id; on + onActivate registers again', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { viewer } = await viewerWithCore();
      const { plugin, late } = keeper('p2706-late-off');
      viewer.use(plugin);
      cleanups.push(commandRegistry.register(descriptor(AFTER)));
      viewer.setPluginUserEnabled(plugin.id, false);
      const dispose = late();
      late(OWNED);
      expect(commandRegistry.get(LATE)).toBeUndefined();
      expect(commandRegistry.get(OWNED)).toBeUndefined();
      expect(ours()).toEqual([BEFORE, AFTER]);
      expect(() => dispose()).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
      viewer.setPluginUserEnabled(plugin.id, true);
      expect(plugin.registrations).toBe(2);
      expect(ours()).toEqual([BEFORE, OWNED, AFTER]);
      // Switched on again: the stored context registers as before.
      late();
      expect(commandRegistry.get(LATE)).toBeDefined();
      viewer.removePlugin(plugin.id);
      expect(commandRegistry.get(LATE)).toBeUndefined();
    });

    it.each([
      ['while on', false],
      ['while switched off', true],
    ])('removePlugin %s: the stored context never registers again; a new install does', async (_what, off) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { viewer } = await viewerWithCore();
      const id = `p2706-late-remove-${off}`;
      const { plugin, late } = keeper(id);
      viewer.use(plugin);
      if (off) viewer.setPluginUserEnabled(id, false);
      viewer.removePlugin(id);
      late(); late(OWNED);
      expect(commandRegistry.get(LATE)).toBeUndefined();
      expect(commandRegistry.get(OWNED)).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      const next = keeper(id);
      viewer.use(next.plugin);
      expect(commandRegistry.get(OWNED)).toBeDefined();
      next.late();
      expect(commandRegistry.get(LATE)).toBeDefined();
      viewer.removePlugin(id);
      expect(commandRegistry.get(LATE)).toBeUndefined();
    });

    it('removePlugin of a switched-off plugin that never registered closes its context as well', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { viewer } = await viewerWithCore();
      let ctx: PluginContext | undefined;
      const plugin = { id: 'p2706-late-silent', init(_v: unknown, c?: PluginContext) { ctx = c; } } as unknown as RVViewerPlugin;
      cleanups.push(() => { commandRegistry.releaseOwner(plugin.id); });
      viewer.use(plugin);
      viewer.setPluginUserEnabled(plugin.id, false);
      viewer.removePlugin(plugin.id);
      ctx!.commands.register(descriptor(LATE));
      expect(commandRegistry.get(LATE)).toBeUndefined();
    });

    it('viewer end: the stored context never registers again', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const handle = await viewerWithCore();
      const { plugin, late } = keeper('p2706-late-end');
      handle.viewer.use(plugin);
      handle.dispose();
      late(); late(OWNED);
      expect(commandRegistry.get(LATE)).toBeUndefined();
      expect(commandRegistry.get(OWNED)).toBeUndefined();
    });
  });

  it('installation-wide commands survive a model change (D5)', async () => {
    const { viewer } = await viewerWithCore();
    const plugin = ownerPlugin('p2706-model');
    viewer.use(plugin);
    const root = new Object3D(); root.name = 'Cell';
    await viewer.loadModel('p2706-a.glb', { data: await objectToGlb(root) });
    expect(commandRegistry.get(OWNED)).toBeDefined();
    viewer.clearModel();
    expect(commandRegistry.get(OWNED)).toBeDefined();
    await viewer.loadModel('p2706-b.glb', { data: await objectToGlb(root) });
    expect(commandRegistry.get(OWNED)).toBeDefined();
    expect(commandRegistry.get(BEFORE)).toBeDefined();
    viewer.removePlugin(plugin.id);
  });
});
