// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2692 / plan-2695 P4: init-owned definitions withdraw on disable/dispose; expired bodies cannot install. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSeamHost, type SeamHost } from './helpers/seam-harness';
import { FeatureLoader, type FeatureBody, type FeatureDefinition } from '../src/core/rv-feature-loader';
import { callPlugin } from '../src/core/viewer/rv-viewer-plugin-host';
import { importFormatRegistry } from '../src/core/import/rv-import-formats';
import { exportProviderRegistry as exports } from '../src/core/export/rv-export-provider';
import { clearAllProblems, getProblem } from '../src/core/hmi/problems-store';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import type { RVViewer } from '../src/core/rv-viewer';

const activationViewers = new WeakMap<RVViewer, { viewer: RVViewer }>();

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const hosts: SeamHost[] = [], ids = new Set<string>();
function setup() {
  const host = createSeamHost();
  hosts.push(host);
  const loader = new FeatureLoader(host.viewer);
  host.internals.features = loader;
  return { host, loader };
}

function definition(id: string, extra: Partial<FeatureDefinition> = {}): FeatureDefinition {
  ids.add(id);
  return {
    id, label: id, origin: 'community', activation: ['component:OwnerReleaseFake', 'mode:planner'],
    load: async () => ({ activate() {} }), ...extra,
  };
}
const formats = (id: string): Partial<FeatureDefinition> => ({
  importFormats: [{ id: `${id}-format`, label: id, extensions: ['ownerfake'] }],
  exports: [{ id: `${id}-export`, label: id, order: 10 }],
});
const hasFormat = (id: string) => importFormatRegistry.raw().some(([owner]) => owner === id);
const row = (loader: FeatureLoader, id: string) => loader.statuses().find(r => r.id === id);
const entryIds = (loader: FeatureLoader) => [...(loader as unknown as { _entries: Map<string, unknown> })._entries.keys()];

beforeEach(() => {
  clearAllProblems();
  for (const method of ['debug', 'info', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => {
  for (const host of hosts.reverse()) host.dispose();
  hosts.length = 0;
  for (const id of ids) { exports.removeOwner(id); importFormatRegistry.removeOwner(id); }
  ids.clear();
  clearAllProblems();
  vi.restoreAllMocks();
});

describe('feature owner release (plan-2692 / plan-2695 P4)', () => {
  it('regression: self-owning plugin survives disable and re-enable', async () => {
    const { host, loader } = setup();
    const dispose = vi.fn();
    const plugin = host.install('A', () => loader.define(definition('self-feature', {
      plugin: { id: 'A', userToggle: true },
    })), { dispose });
    await loader.ensure('self-feature', 'component:OwnerReleaseFake');
    host.disable('A');
    expect(host.viewer.getPlugin('A')).toBe(plugin);
    expect(dispose).not.toHaveBeenCalled();
    host.enable('A');
    expect(loader.isDeclared('self-feature')).toBe(true);
    await loader.ensure('self-feature', 'component:OwnerReleaseFake');
    expect(loader.isActive('self-feature')).toBe(true);
  });

  it('regression: obsolete activation does not block a restored activation', async () => {
    const { host, loader } = setup();
    const gates = [deferred<void>(), deferred<void>()];
    const entered = [deferred<void>(), deferred<void>()];
    const init = vi.fn();
    let attempt = 0;
    host.install('A', () => loader.define(definition('pending', {
      plugin: { id: 'runtime', userToggle: true },
      load: async () => ({ async activate(viewer) {
        const index = attempt++;
        entered[index].resolve();
        await gates[index].promise;
        if (!viewer.getPlugin('runtime')) viewer.use({ id: 'runtime', init });
      } }),
    })));
    const old = loader.ensure('pending', 'component:OwnerReleaseFake');
    await entered[0].promise;
    host.disable('A');
    host.enable('A');
    const fresh = loader.ensure('pending', 'component:OwnerReleaseFake');
    await entered[1].promise;
    gates[1].resolve();
    await fresh;
    gates[0].resolve();
    await old;
    expect(init).toHaveBeenCalledOnce();
    expect(host.viewer.getPlugin('runtime')).toBeDefined();
    expect(row(loader, 'pending')?.state).toBe('active');
  });

  for (const sameFeatureId of [false, true]) {
    it.each([false, true])(`regression: a live replacement overrides parked definitions (same feature id: ${sameFeatureId}, obsolete settled: %s)`, async settleFirst => {
      const { host, loader } = setup();
      const entered = deferred<void>(), gate = deferred<void>(), init = vi.fn();
      host.install('A', () => loader.define(definition('F', {
        plugin: { id: 'P', userToggle: true },
        load: async () => ({ async activate() { entered.resolve(); await gate.promise; } }),
      })));
      const old = loader.ensure('F', 'component:OwnerReleaseFake');
      await entered.promise;
      host.disable('A');
      const replacementId = sameFeatureId ? 'F' : 'replacement';
      host.install('B', () => loader.define(definition(replacementId, {
        label: 'B replacement', plugin: { id: 'P', userToggle: true },
        load: async () => ({ activate(viewer) { viewer.use({ id: 'P', init }); } }),
      })));
      if (settleFirst) { gate.resolve(); await old; }
      await loader.ensureForComponentTypes(['OwnerReleaseFake']);
      const replacement = row(loader, replacementId);
      gate.resolve();
      await old;
      expect(init).toHaveBeenCalledOnce();
      expect(host.viewer.getPlugin('P')).toBeDefined();
      expect(row(loader, replacementId)).toBe(replacement);
      expect(replacement).toMatchObject({ label: 'B replacement', state: 'active' });
      expect(loader.mayInstall('P')).toBe(true);
      if (!sameFeatureId) expect(row(loader, 'F')).toBeUndefined();
      expect(host.errors).toEqual([]);
    });
  }

  it('regression: restored owner leaves its core child enabled', async () => {
    const { host, loader } = setup();
    const init = vi.fn(), deactivate = vi.fn();
    host.install('A', () => loader.define(definition('core-feature', {
      plugin: { id: 'core-runtime', userToggle: true, core: true },
      load: async () => ({ activate(viewer) {
        if (!viewer.getPlugin('core-runtime')) viewer.use({ id: 'core-runtime', core: true, init, onDeactivate: deactivate });
      } }),
    })));
    await loader.ensure('core-feature', 'component:OwnerReleaseFake');
    host.disable('A');
    host.enable('A');
    await loader.ensure('core-feature', 'component:OwnerReleaseFake');
    expect(host.viewer.isPluginUserDisabled('core-runtime')).toBe(false);
    expect(deactivate).not.toHaveBeenCalled();
    expect(init).toHaveBeenCalledOnce();
    expect(loader.isActive('core-feature')).toBe(true);
  });

  it('regression: disabling a parent-owned runtime cleans its formats and exports', async () => {
    const { host, loader } = setup();
    host.install('A', () => loader.define(definition('F', {
      ...formats('F'), plugin: { id: 'F', userToggle: true },
      load: async () => ({ activate(viewer) { viewer.use({ id: 'F', init() {} }); } }),
    })));
    await loader.ensure('F', 'component:OwnerReleaseFake');
    expect(hasFormat('F')).toBe(true);
    expect(exports.owners.has('F')).toBe(true);
    host.disable('F');
    expect(hasFormat('F')).toBe(false);
    expect(exports.owners.has('F')).toBe(false);
    host.enable('F');
    expect(hasFormat('F')).toBe(true);
    expect(exports.owners.has('F')).toBe(true);
  });

  it.each([false, true])('activates with the real viewer identity (exports: %s)', async withExports => {
    const { host, loader } = setup();
    loader.define(definition('identity', {
      ...(withExports ? formats('identity') : {}),
      load: async () => ({ activate(viewer) { activationViewers.set(viewer, { viewer }); } }),
    }));
    await loader.ensure('identity', 'component:OwnerReleaseFake');
    expect(activationViewers.get(host.viewer)).toBeDefined();
    expect(activationViewers.get(host.viewer)?.viewer).toBe(host.viewer);
  });

  it('declines parked plugin ids without init, slots or registration events and permits unknown ids', () => {
    const { host, loader } = setup();
    host.install('A', () => loader.define(definition('mapped-feature', {
      plugin: { id: 'mapped-plugin', userToggle: true },
    })));
    host.disable('A');
    const init = vi.fn(), event = vi.fn();
    host.viewer.on('plugins-changed', event);
    host.viewer.use({ id: 'mapped-plugin', init, slots: [{ slot: 'overlay', component: () => null }] });
    expect(init).not.toHaveBeenCalled();
    expect(host.viewer.getPlugin('mapped-plugin')).toBeUndefined();
    expect(host.viewer.uiRegistry.getSlotComponents('overlay')).toEqual([]);
    expect(event).not.toHaveBeenCalled();
    expect(loader.mayInstall('mapped-feature')).toBe(true); // Its runtime plugin has a distinct id.
    expect(loader.mayInstall('unrelated')).toBe(true);
    host.enable('A');
    host.viewer.use({ id: 'mapped-plugin', init });
    expect(init).toHaveBeenCalledOnce();
    host.disable('A');
    expect(host.viewer.getPlugin('mapped-plugin')).toBeDefined();
    host.remove('A');
    expect(host.viewer.getPlugin('mapped-plugin')).toBeDefined();
  });

  it('keeps a feature declared when its distinct plugin id is disabled during activation', async () => {
    const { host, loader } = setup();
    const entered = deferred<void>(), gate = deferred<void>(), init = vi.fn();
    loader.define(definition('mapped-wait', {
      plugin: { id: 'mapped-runtime', userToggle: true },
      load: async () => ({ async activate(viewer) {
        entered.resolve();
        await gate.promise;
        viewer.use({ id: 'mapped-runtime', init });
      } }),
    }));
    const pending = loader.ensure('mapped-wait', 'component:OwnerReleaseFake');
    await entered.promise;
    host.disable('mapped-runtime');
    gate.resolve();
    await pending;
    expect(init).not.toHaveBeenCalled();
    expect(host.viewer.getPlugin('mapped-runtime')).toBeUndefined();
    expect(row(loader, 'mapped-wait')?.state).toBe('declared');
    host.enable('mapped-runtime');
    await loader.ensure('mapped-wait', 'component:OwnerReleaseFake');
    expect(init).toHaveBeenCalledOnce();
    expect(loader.isActive('mapped-wait')).toBe(true);
  });

  it('leaves plugins no feature maps to the host rules: persisted-off installs disabled and can be switched on', () => {
    const { host, loader } = setup();
    const init = vi.fn();
    host.disable('ordinary');
    expect(loader.mayInstall('ordinary')).toBe(true);
    host.viewer.use({ id: 'ordinary', init });
    expect(init).toHaveBeenCalledOnce();
    expect(host.viewer.getPlugin('ordinary')).toBeDefined();
    expect(host.viewer.isPluginUserDisabled('ordinary')).toBe(true);
    host.enable('ordinary');
    expect(host.viewer.isPluginUserDisabled('ordinary')).toBe(false);
    expect(host.viewer.getPlugin('ordinary')).toBeDefined();
  });

  it('blocks a live definition whose own owner is user-disabled', () => {
    const { host, loader } = setup();
    host.install('A', () => {
      host.disable('A');
      loader.define(definition('live', { plugin: { id: 'P', userToggle: true } }));
    });
    expect(loader.isOnDemand('live')).toBe(true);
    expect(loader.mayInstall('P')).toBe(false);
    host.enable('A');
    expect(loader.mayInstall('P')).toBe(true);
  });

  it('an unrelated persisted-off install follows host rules and does not decline the activation', async () => {
    const { host, loader } = setup();
    const init = vi.fn();
    host.disable('unrelated');
    loader.define(definition('information', { load: async () => ({ activate(viewer) {
      viewer.use({ id: 'unrelated', init });
    } }) }));
    await loader.ensure('information', 'component:OwnerReleaseFake');
    expect(host.viewer.getPlugin('unrelated')).toBeDefined();
    expect(host.viewer.isPluginUserDisabled('unrelated')).toBe(true);
    expect(loader.isActive('information')).toBe(true);
  });

  it('blocks a replaced entry from installing after its activation resumes', async () => {
    const { host, loader } = setup();
    const entered = deferred<void>(), gate = deferred<void>(), init = vi.fn();
    loader.define(definition('replaced', {
      plugin: { id: 'old-plugin', userToggle: true },
      load: async () => ({ async activate(viewer) {
        entered.resolve();
        await gate.promise;
        viewer.use({ id: 'old-plugin', init });
      } }),
    }));
    const pending = loader.ensure('replaced', 'component:OwnerReleaseFake');
    await entered.promise;
    loader.define(definition('replaced', { label: 'replacement' }));
    await loader.ensure('replaced', 'component:OwnerReleaseFake');
    const replacement = row(loader, 'replaced');
    gate.resolve();
    await pending;
    expect(init).not.toHaveBeenCalled();
    expect(host.viewer.getPlugin('old-plugin')).toBeUndefined();
    expect(row(loader, 'replaced')).toBe(replacement);
    expect(loader.isActive('replaced')).toBe(true);
  });

  it('removes a self-owned plugin once when dispose releases its feature', () => {
    const { host, loader } = setup();
    const dispose = vi.fn(), event = vi.fn();
    host.install('self', () => loader.define(definition('self-feature', {
      plugin: { id: 'self', userToggle: true },
    })), { dispose });
    const unrelated = host.install('unrelated', () => {});
    host.viewer.on('plugins-changed', event);
    host.remove('self');
    expect(dispose).toHaveBeenCalledOnce();
    expect(event.mock.calls.filter(([e]) => e.kind === 'removed' && e.id === 'self')).toHaveLength(1);
    expect(host.viewer.getPlugin('self')).toBeUndefined();
    expect(host.viewer.getPlugin('unrelated')).toBe(unrelated);
    expect(loader.isDeclared('self-feature')).toBe(false);
    expect(host.errors).toEqual([]);
  });

  it('leaves core plugins untouched during temporary and final owner release', async () => {
    const { host, loader } = setup();
    const deactivate = vi.fn(), dispose = vi.fn();
    host.install('A', () => loader.define(definition('core-feature', {
      plugin: { id: 'core-runtime', userToggle: true, core: true },
      load: async () => ({ activate(viewer) {
        viewer.use({ id: 'core-runtime', core: true, init() {}, onDeactivate: deactivate, dispose,
          slots: [{ slot: 'overlay', component: () => null }] });
      } }),
    })));
    await loader.ensure('core-feature', 'component:OwnerReleaseFake');
    host.disable('A');
    expect(host.viewer.getPlugin('core-runtime')).toBeDefined();
    expect(host.viewer.isPluginUserDisabled('core-runtime')).toBe(false);
    expect(deactivate).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    expect(host.viewer.uiRegistry.getSlotComponents('overlay')).toHaveLength(1);
    expect(loader.isDeclared('core-feature')).toBe(false);
    host.remove('A');
    expect(host.viewer.getPlugin('core-runtime')).toBeDefined();
    expect(host.viewer.isPluginUserDisabled('core-runtime')).toBe(false);
    expect(deactivate).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
  });

  it('withdraws every definition resource and restores entries and status order before lifecycle delivery', async () => {
    const { host, loader } = setup();
    let guards = 0;
    vi.spyOn(host.viewer.modes, 'registerEnterGuard').mockImplementation(() => {
      ++guards;
      return () => { --guards; };
    });
    await loader.recordStartup('boot-before', async () => {});
    const activated = vi.fn();
    host.install('A', () => {
      loader.define(definition('first', { ...formats('first'), load: async () => ({ activate: activated }) }));
      loader.define(definition('second', formats('second')));
    }, { onActivate() {
      expect(entryIds(loader)).toEqual(['first', 'second', 'other', 'late']);
      expect(loader.statuses().map(r => r.id)).toEqual(['boot-before', 'first', 'second', 'other', 'boot-after', 'late']);
    } });
    host.install('B', () => loader.define(definition('other', { activation: [] })));
    await loader.recordStartup('boot-after', async () => {});
    await loader.ensure('first', 'component:OwnerReleaseFake');
    host.disable('A');
    for (const id of ['first', 'second']) {
      expect(loader.isDeclared(id)).toBe(false);
      expect(loader.isOnDemand(id)).toBe(false);
      expect(row(loader, id)).toBeUndefined();
      expect(hasFormat(id)).toBe(false);
      expect(exports.owners.has(id)).toBe(false);
    }
    expect(guards).toBe(0);
    expect(loader.pendingFeatureForComponentType('OwnerReleaseFake')).toBeNull();
    loader.define(definition('late', { activation: [] }));
    host.enable('A');
    expect(entryIds(loader)).toEqual(['first', 'second', 'other', 'late']);
    expect(loader.statuses().map(r => r.id)).toEqual(['boot-before', 'first', 'second', 'other', 'boot-after', 'late']);
    expect(guards).toBe(2);
    for (const id of ['first', 'second']) {
      expect(hasFormat(id)).toBe(true);
      expect(exports.owners.has(id)).toBe(true);
      expect(row(loader, id)?.state).toBe('declared');
    }
    await loader.ensure('first', 'component:OwnerReleaseFake');
    expect(activated).toHaveBeenCalledTimes(2);
    host.remove('A'); // Restored definitions still belong to A.
    expect(entryIds(loader)).toEqual(['other', 'late']);
    expect(host.errors).toEqual([]);
  });

  it('final release drops parked definitions and their old ordering keys', () => {
    const { host, loader } = setup();
    host.install('A', () => loader.define(definition('parked')));
    host.disable('A');
    host.remove('A');
    loader.define(definition('later'));
    loader.restoreOwner('A');
    expect(loader.isDeclared('parked')).toBe(false);
    loader.define(definition('parked'));
    expect(entryIds(loader)).toEqual(['later', 'parked']);
    expect(loader.statuses().map(r => r.id)).toEqual(['later', 'parked']);
  });

  it('does not restore over another owner; id-only removal still cleans registries', () => {
    const { host, loader } = setup();
    host.install('A', () => loader.define(definition('A', formats('A'))));
    host.disable('A');
    host.install('B', () => loader.define(definition('A', { ...formats('A'), label: 'replacement' })));
    host.enable('A');
    host.disable('A');
    host.enable('A');
    host.remove('A');
    expect(row(loader, 'A')).toMatchObject({ label: 'replacement', state: 'declared' });
    expect(hasFormat('A')).toBe(false);
    expect(exports.owners.has('A')).toBe(false);
    host.remove('B');
    expect(loader.isDeclared('A')).toBe(false);
  });

  for (const withExports of [false, true]) {
    it.each([false, true])(`withdraws an import in flight and restores a fresh attempt (exports: ${withExports}, reject: %s)`, async reject => {
      const { host, loader } = setup();
      const gate = deferred<FeatureBody>(), started = deferred<void>();
      const stale = vi.fn(), fresh = vi.fn();
      const load = vi.fn().mockImplementationOnce(() => { started.resolve(); return gate.promise; })
        .mockResolvedValue({ activate: fresh });
      host.install('A', () => loader.define(definition('pending', { ...(withExports ? formats('pending') : {}), load })));
      const old = loader.ensure('pending', 'component:OwnerReleaseFake');
      await started.promise;
      host.disable('A');
      if (reject) gate.reject(new Error('withdrawn import')); else gate.resolve({ activate: stale });
      await expect(old).resolves.toBeUndefined();
      expect(stale).not.toHaveBeenCalled();
      expect(row(loader, 'pending')).toBeUndefined();
      expect(getProblem('feature-load-failed:pending')).toBeUndefined();
      host.enable('A');
      await loader.ensure('pending', 'component:OwnerReleaseFake');
      expect(fresh).toHaveBeenCalledOnce();
      expect(loader.isActive('pending')).toBe(true);
      expect(host.errors).toEqual([]);
    });
  }

  for (const withExports of [false, true]) {
    it.each(['disable', 'remove'] as const)(`blocks late use from a held activate after %s (exports: ${withExports})`, async action => {
      const { host, loader } = setup();
      const gate = deferred<void>(), entered = deferred<void>(), init = vi.fn();
      let first = true;
      host.install('A', () => loader.define(definition('held', {
        plugin: { id: 'installed', userToggle: true },
        ...(withExports ? formats('held') : {}),
        load: async () => ({ async activate(viewer, ctx) {
          if (first) { first = false; entered.resolve(); await gate.promise; }
          viewer.use({ id: 'installed', init, slots: [{ slot: 'overlay', component: () => null }] });
          ctx?.registerExportProvider({ id: 'held-export', label: 'Held', modes: () => [], run: async () => { throw new Error('unused'); } });
        } }),
      })));
      const old = loader.ensure('held', 'component:OwnerReleaseFake');
      await entered.promise;
      host[action]('A');
      gate.resolve();
      await old;
      expect(init).not.toHaveBeenCalled();
      expect(host.viewer.getPlugin('installed')).toBeUndefined();
      expect(host.viewer.uiRegistry.getSlotComponents('overlay')).toEqual([]);
      expect(exports.get('held-export')).toBeUndefined();
      expect(row(loader, 'held')).toBeUndefined();
      expect(getProblem('feature-load-failed:held')).toBeUndefined();
      if (action === 'disable') {
        host.enable('A');
        await loader.ensure('held', 'component:OwnerReleaseFake');
        expect(init).toHaveBeenCalledOnce();
        expect(loader.isActive('held')).toBe(true);
      }
      expect(host.errors).toEqual([]);
    });
  }

  it.each(['disable', 'remove'] as const)('leaves body-installed plugins to their installer after owner %s and final release', async action => {
    const { host, loader } = setup();
    const entered = deferred<void>(), gate = deferred<void>(), dispose = vi.fn();
    host.install('A', () => loader.define(definition('installed-feature', { plugin: { id: 'body-plugin', userToggle: true }, load: async () => ({ async activate(viewer) {
      viewer.use({ id: 'body-plugin', init() {}, dispose, slots: [{ slot: 'overlay', component: () => null }] });
      entered.resolve();
      await gate.promise;
    } }) })));
    const pending = loader.ensure('installed-feature', 'component:OwnerReleaseFake');
    await entered.promise;
    host[action]('A');
    if (action === 'disable') {
      expect(host.viewer.getPlugin('body-plugin')).toBeDefined();
      expect(dispose).not.toHaveBeenCalled();
      expect(host.viewer.uiRegistry.getSlotComponents('overlay')).toHaveLength(1);
      host.remove('A');
    }
    expect(host.viewer.getPlugin('body-plugin')).toBeDefined();
    expect(dispose).not.toHaveBeenCalled();
    expect(host.viewer.uiRegistry.getSlotComponents('overlay')).toHaveLength(1);
    gate.resolve();
    await pending;
    expect(row(loader, 'installed-feature')).toBeUndefined();
    expect(host.viewer.getPlugin('A')).toBeUndefined();
    host.remove('body-plugin'); // Its installer can explicitly release the child.
    expect(dispose).toHaveBeenCalledOnce();
    expect(host.viewer.uiRegistry.getSlotComponents('overlay')).toEqual([]);
    expect(host.errors).toEqual([]);
  });

  it('checks intent immediately before ownerless body installs after a dependency wait', async () => {
    const { host, loader } = setup();
    const entered = deferred<void>(), gate = deferred<void>(), init = vi.fn();
    loader.define(definition('ownerless-wait', { load: async () => ({ async activate(viewer) {
      entered.resolve();
      await gate.promise;
      viewer.use({ id: 'ownerless-wait', init, slots: [{ slot: 'overlay', component: () => null }] });
    } }) }));
    const pending = loader.ensure('ownerless-wait', 'component:OwnerReleaseFake');
    await entered.promise;
    host.disable('ownerless-wait');
    gate.resolve();
    await pending;
    expect(init).not.toHaveBeenCalled();
    expect(host.viewer.getPlugin('ownerless-wait')).toBeUndefined();
    expect(host.viewer.uiRegistry.getSlotComponents('overlay')).toEqual([]);
    expect(loader.isActive('ownerless-wait')).toBe(false);
    host.enable('ownerless-wait');
    await loader.ensure('ownerless-wait', 'component:OwnerReleaseFake');
    expect(init).toHaveBeenCalledOnce();
    expect(host.viewer.uiRegistry.getSlotComponents('overlay')).toHaveLength(1);
  });

  it('starts a new activation while the withdrawn import is still pending', async () => {
    const { host, loader } = setup();
    const started = deferred<void>(), gate = deferred<FeatureBody>();
    const stale = vi.fn(), fresh = vi.fn();
    const load = vi.fn().mockImplementationOnce(() => { started.resolve(); return gate.promise; })
      .mockResolvedValue({ activate: fresh });
    host.install('A', () => loader.define(definition('pending', { load })));
    const old = loader.ensure('pending', 'component:OwnerReleaseFake');
    await started.promise;
    host.disable('A');
    host.enable('A');
    const restored = loader.ensure('pending', 'component:OwnerReleaseFake');
    expect(restored).not.toBe(old);
    await restored;
    const status = row(loader, 'pending');
    gate.resolve({ activate: stale });
    await old;
    expect(stale).not.toHaveBeenCalled();
    expect(fresh).toHaveBeenCalledOnce();
    expect(row(loader, 'pending')).toBe(status);
    expect(loader.isActive('pending')).toBe(true);
    expect(loader.hasActivationsInFlight()).toBe(false);
  });

  it.each([false, true])('stale export activation preserves restored providers and allows a live plugin id (reject: %s)', async reject => {
    const { host, loader } = setup();
    const entered = deferred<void>(), gate = deferred<void>();
    let first = true;
    host.install('A', () => loader.define(definition('out', { ...formats('out'), plugin: { id: 'stale-plugin', userToggle: true }, load: async () => ({
      async activate(viewer, ctx) {
        ctx!.registerExportProvider({ id: 'out-export', label: 'Out', modes: () => [], run: async () => { throw new Error('unused'); } });
        if (first) {
          first = false;
          entered.resolve();
          await gate.promise;
          viewer.use({ id: 'stale-plugin', init() {} });
        }
      },
    }) })));
    const old = loader.ensure('out', 'component:OwnerReleaseFake');
    await entered.promise;
    host.disable('A');
    host.enable('A');
    await loader.ensure('out', 'component:OwnerReleaseFake');
    const provider = exports.get('out-export'), status = row(loader, 'out');
    expect(provider).toBeDefined();
    if (reject) gate.reject(new Error('withdrawn activation')); else gate.resolve();
    await expect(old).resolves.toBeUndefined();
    expect(!!host.viewer.getPlugin('stale-plugin')).toBe(!reject);
    expect(exports.get('out-export')).toBe(provider);
    expect(row(loader, 'out')).toBe(status);
    expect(loader.isActive('out')).toBe(true);
    expect(getProblem('feature-load-failed:out')).toBeUndefined();
    expect(host.errors).toEqual([]);
  });

  it('preserves plugins that were installed before the body used them', async () => {
    const { host, loader } = setup();
    const dispose = vi.fn();
    const existing = host.install('existing', () => {}, { dispose });
    host.install('A', () => loader.define(definition('reuse', {
      plugin: { id: 'existing', userToggle: true },
      load: async () => ({ activate(viewer) { viewer.use(existing); } }),
    })));
    await loader.ensure('reuse', 'component:OwnerReleaseFake');
    host.disable('A');
    host.remove('A');
    expect(host.viewer.getPlugin('existing')).toBe(existing);
    expect(dispose).not.toHaveBeenCalled();
  });

  it('never withdraws ownerless definitions, including across disable and removal', async () => {
    const { host, loader } = setup();
    loader.define(definition('ownerless', formats('ownerless')));
    await loader.recordStartup('boot', async () => {});
    host.install('A', () => loader.define(definition('owned')));
    host.disable('A');
    expect(loader.isDeclared('owned')).toBe(false);
    host.clearModel();
    host.remove('A');
    expect(loader.isDeclared('owned')).toBe(false);
    expect(loader.isOnDemand('ownerless')).toBe(true);
    expect(hasFormat('ownerless')).toBe(true);
    expect(exports.owners.has('ownerless')).toBe(true);
    expect(loader.isActive('boot')).toBe(true);
  });

  it('removePlugin withdraws every owned definition, format, export, status and mode guard', () => {
    const { host, loader } = setup();
    const off = vi.fn();
    vi.spyOn(host.viewer.modes, 'registerEnterGuard').mockReturnValue(off);
    host.install('A', () => {
      loader.define(definition('first', formats('first')));
      loader.define(definition('second', formats('second')));
    });
    host.install('B', () => loader.define(definition('other', formats('other'))));
    host.remove('A');
    for (const id of ['first', 'second']) {
      expect(loader.isDeclared(id)).toBe(false);
      expect(loader.isOnDemand(id)).toBe(false);
      expect(row(loader, id)).toBeUndefined();
      expect(hasFormat(id)).toBe(false);
      expect(exports.owners.has(id)).toBe(false);
    }
    expect(off).toHaveBeenCalledTimes(2);
    expect(loader.isDeclared('other')).toBe(true);
    expect(hasFormat('other')).toBe(true);
    expect(exports.owners.has('other')).toBe(true);
  });

  it.each(['exports', 'status'] as const)('preserves a replacement defined by a synchronous %s listener during removal', source => {
    const { host, loader } = setup();
    host.install('A', () => loader.define(definition('shared', formats('shared'))));
    const replacement = definition('shared', { ...formats('replacement'), label: 'replacement' });
    let replaced = false;
    const replace = () => {
      if (replaced || loader.isOnDemand('shared')) return;
      replaced = true;
      host.install('B', () => loader.define(replacement));
    };
    const off = source === 'exports' ? exports.onChange(replace) : loader.subscribe(replace);
    try {
      host.remove('A');
      expect(replaced).toBe(true);
      expect(loader.isOnDemand('shared')).toBe(true);
      expect(importFormatRegistry.raw().find(([owner]) => owner === 'shared')?.[1]).toEqual(replacement.importFormats);
      expect(exports.owners.get('shared')?.entries).toEqual(replacement.exports);
      expect(row(loader, 'shared')).toMatchObject({ label: 'replacement', state: 'declared' });
      expect(host.errors).toEqual([]);
    } finally {
      off();
    }
    host.remove('B');
    expect(loader.isDeclared('shared')).toBe(false);
  });

  it.each([false, true])('direct dispose withdraws without an event (throwing hook: %s)', throwing => {
    const { host, loader } = setup();
    const plugin = host.install('A', () => loader.define(definition('direct', formats('direct'))),
      throwing ? { dispose() { throw new Error('expected dispose failure'); } } : {});
    const event = vi.fn();
    host.viewer.on('plugins-changed', event);
    callPlugin(plugin, 'dispose');
    expect(event).not.toHaveBeenCalled();
    expect(host.errors).toHaveLength(throwing ? 1 : 0);
    expect(loader.isDeclared('direct')).toBe(false);
    expect(hasFormat('direct')).toBe(false);
    expect(exports.owners.has('direct')).toBe(false);
    callPlugin(plugin, 'dispose'); // Cleanup is idempotent, including with a missing hook.
    expect(row(loader, 'direct')).toBeUndefined();
  });

  for (const withExports of [false, true]) {
    it.each([false, true])(`ignores an import settling after removal (exports: ${withExports}, reject: %s)`, async reject => {
      const { host, loader } = setup();
      const gate = deferred<FeatureBody>(), started = deferred<void>(), activate = vi.fn();
      host.install('A', () => loader.define(definition('pending', {
        ...(withExports ? formats('pending') : {}),
        load: () => { started.resolve(); return gate.promise; },
      })));
      const activity: boolean[] = [];
      const off = loader.subscribe(() => activity.push(loader.hasActivationsInFlight()));
      const pending = loader.ensure('pending', 'component:OwnerReleaseFake');
      await started.promise;
      host.remove('A');
      expect(activity.at(-1)).toBe(true);
      if (reject) gate.reject(new Error('old import')); else gate.resolve({ activate });
      await expect(pending).resolves.toBeUndefined();
      expect(activate).not.toHaveBeenCalled();
      expect(loader.isDeclared('pending')).toBe(false);
      expect(row(loader, 'pending')).toBeUndefined();
      expect(getProblem('feature-load-failed:pending')).toBeUndefined();
      expect(loader.hasActivationsInFlight()).toBe(false);
      expect(activity.at(-1)).toBe(false);
      off();
      expect(host.errors).toEqual([]);
    });
  }

  it.each([false, true])('ignores an async activate settling after removal (reject: %s)', async reject => {
    const { host, loader } = setup();
    const entered = deferred<void>(), gate = deferred<void>();
    host.install('A', () => loader.define(definition('activating', { load: async () => ({
      async activate() { entered.resolve(); await gate.promise; },
    }) })));
    const pending = loader.ensure('activating', 'component:OwnerReleaseFake');
    await entered.promise;
    host.remove('A');
    if (reject) gate.reject(new Error('old activation')); else gate.resolve();
    await expect(pending).resolves.toBeUndefined();
    expect(row(loader, 'activating')).toBeUndefined();
    expect(getProblem('feature-load-failed:activating')).toBeUndefined();
    expect(loader.hasActivationsInFlight()).toBe(false);
    expect(host.errors).toEqual([]);
  });

  it('preserves a replacement owned by B when removing A, including late settlement of A', async () => {
    const { host, loader } = setup();
    const gate = deferred<FeatureBody>(), started = deferred<void>(), activate = vi.fn();
    host.install('A', () => loader.define(definition('shared', {
      ...formats('shared'), load: () => { started.resolve(); return gate.promise; },
    })));
    const activity: boolean[] = [];
    const off = loader.subscribe(() => activity.push(loader.hasActivationsInFlight()));
    const old = loader.ensure('shared', 'component:OwnerReleaseFake');
    await started.promise;
    host.install('B', () => loader.define(definition('shared', { ...formats('shared'), label: 'replacement' })));
    host.remove('A');
    await loader.ensure('shared', 'component:OwnerReleaseFake');
    const replacement = row(loader, 'shared');
    expect(activity.at(-1)).toBe(true);
    const notifications = activity.length;
    gate.resolve({ activate });
    await old;
    expect(activate).not.toHaveBeenCalled();
    expect(row(loader, 'shared')).toBe(replacement);
    expect(activity).toHaveLength(notifications + 1);
    expect(activity.at(-1)).toBe(false);
    off();
    expect(replacement?.label).toBe('replacement');
    expect(loader.isActive('shared')).toBe(true);
    expect(hasFormat('shared')).toBe(true);
    expect(exports.owners.has('shared')).toBe(true);
    host.remove('B');
    expect(loader.isDeclared('shared')).toBe(false);
  });

  for (const batch of ['mode', 'components'] as const) {
    it.each([false, true])(`${batch} batch skips withdrawn entries (replacement: %s)`, async replace => {
      const { host, loader } = setup();
      const gate = deferred<FeatureBody>(), started = deferred<void>();
      const activate = vi.fn(), secondActivate = vi.fn();
      const secondLoad = vi.fn(async () => ({ activate: secondActivate }));
      const replacementLoad = vi.fn(async () => ({ activate: secondActivate }));
      host.install('A', () => {
        loader.define(definition('first', { load: () => { started.resolve(); return gate.promise; } }));
        loader.define(definition('second', { load: secondLoad }));
      });
      const pending = batch === 'mode'
        ? loader.ensureForMode('planner')
        : loader.ensureForComponentTypes(['OwnerReleaseFake']);
      await started.promise;
      host.remove('A');
      if (replace) host.install('B', () => loader.define(definition('second', { load: replacementLoad })));
      gate.resolve({ activate });
      await expect(pending).resolves.toBeUndefined();
      expect(activate).not.toHaveBeenCalled();
      expect(secondLoad).not.toHaveBeenCalled();
      expect(replacementLoad).not.toHaveBeenCalled();
      expect(secondActivate).not.toHaveBeenCalled();
      expect(row(loader, 'first')).toBeUndefined();
      expect(row(loader, 'second')?.state).toBe(replace ? 'declared' : undefined);
      expect(loader.hasActivationsInFlight()).toBe(false);
      expect(host.errors).toEqual([]);
    });

    it(`${batch} batch propagates a current feature's activation error`, async () => {
      const { host, loader } = setup();
      const error = new Error('current activation failed');
      host.install('A', () => loader.define(definition('fails', {
        load: async () => ({ activate() { throw error; } }),
      })));
      const pending = batch === 'mode'
        ? loader.ensureForMode('planner')
        : loader.ensureForComponentTypes(['OwnerReleaseFake']);
      await expect(pending).rejects.toBe(error);
      expect(row(loader, 'fails')?.state).toBe('failed');
      expect(getProblem('feature-load-failed:fails')).toBeDefined();
      expect(host.errors).toHaveLength(1);
    });
  }

  it('keeps a replacement definition but cleans registries on identity-free removal', () => {
    const { host, loader } = setup();
    host.install('A', () => loader.define(definition('A', formats('A'))));
    host.install('B', () => loader.define(definition('A', { ...formats('A'), label: 'replacement' })));
    host.remove('A');
    expect(loader.isDeclared('A')).toBe(true); // Owner release preserves B's entry.
    expect(row(loader, 'A')?.label).toBe('replacement');
    expect(hasFormat('A')).toBe(false);
    expect(exports.owners.has('A')).toBe(false);
  });

  it('restores the previous owner after init throws', () => {
    const { host, loader } = setup();
    host.viewer.use({ id: 'throws', init() {
      loader.define(definition('before-throw'));
      throw new Error('expected init failure');
    } } as RVViewerPlugin);
    expect(host.errors).toHaveLength(1);
    expect(loader._owner).toBeUndefined();
    loader.define(definition('after-throw'));
    host.remove('throws');
    expect(loader.isDeclared('before-throw')).toBe(false);
    expect(loader.isDeclared('after-throw')).toBe(true);
  });

  it('saves and restores owners across a nested install', () => {
    const { host, loader } = setup();
    host.install('A', () => {
      loader.define(definition('a-before'));
      host.install('B', () => loader.define(definition('b-init')));
      loader.define(definition('a-after'));
    });
    expect(loader._owner).toBeUndefined();
    host.remove('A');
    expect(loader.isDeclared('a-before')).toBe(false);
    expect(loader.isDeclared('a-after')).toBe(false);
    expect(loader.isDeclared('b-init')).toBe(true);
    host.remove('B');
    expect(loader.isDeclared('b-init')).toBe(false);
  });
});
