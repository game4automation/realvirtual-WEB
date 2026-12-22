// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { FeatureLoader, type FeatureBody, type FeatureDefinition } from '../src/core/rv-feature-loader';
import { createSeamHost } from './helpers/seam-harness';

afterEach(() => vi.restoreAllMocks());

function setup() {
  const host = createSeamHost();
  const loader = new FeatureLoader(host.viewer);
  host.internals.features = loader;
  return { host, loader };
}

function declarePlugin(loader: FeatureLoader, id: string, trigger: 'mode:planner' | 'component:SeamPlugin') {
  const onModelLoaded = vi.fn();
  const init = vi.fn();
  const load = vi.fn(async (): Promise<FeatureBody> => ({
    activate(viewer) {
      viewer.use({ id, init, onModelLoaded, slots: [{ slot: 'toolbar-button', component: () => null }] }, 'core');
    },
  }));
  loader.define({ id, label: id, activation: [trigger], origin: 'community', load });
  const fire = () => trigger === 'mode:planner'
    ? loader.ensureForMode('planner')
    : loader.ensureForComponentTypes(['SeamPlugin']);
  return { load, init, onModelLoaded, fire };
}

describe('plugin features and installation-independent intent (plan-2695 P1)', () => {
  it('mode and component bodies install once with core origin and receive the current model retroactively', async () => {
    const { host, loader } = setup();
    try {
      await host.load();
      const mode = declarePlugin(loader, 'seam-mode-plugin', 'mode:planner');
      const component = declarePlugin(loader, 'seam-component-plugin', 'component:SeamPlugin');
      expect(host.viewer.getPlugins()).toHaveLength(0);
      await mode.fire();
      await component.fire();
      await mode.fire();
      await component.fire();
      for (const fake of [mode, component]) {
        expect(fake.load).toHaveBeenCalledOnce();
        expect(fake.init).toHaveBeenCalledOnce();
        expect(fake.onModelLoaded).toHaveBeenCalledOnce();
      }
      expect(host.viewer.getPluginOrigin('seam-mode-plugin')).toBe('core');
      expect(host.viewer.getPluginOrigin('seam-component-plugin')).toBe('core');
      expect(host.errors).toEqual([]);
    } finally { host.dispose(); }
  });

  // RED at 9350a2eb1: unknown-id user intent is dropped and never exported.
  it.each(['mode:planner', 'component:SeamPlugin'] as const)('off survives persistence export/import before %s', async trigger => {
    const first = setup();
    const next = setup();
    try {
      first.host.viewer.setPluginUserEnabled('seam-pending', false);
      const persisted: string[] = JSON.parse(JSON.stringify(first.host.viewer.getPersistedPluginOverrideIds()));
      expect(persisted).toEqual(['seam-pending']);
      next.host.viewer.applyPersistedPluginOverrides(persisted);
      expect(next.host.viewer.getPersistedPluginOverrideIds()).toEqual(persisted);
      expect(next.host.viewer.isPluginUserDisabled('seam-pending')).toBe(true);
      await next.host.load();
      const fake = declarePlugin(next.loader, 'seam-pending', trigger);
      await fake.fire();
      // P4 checks intent immediately before a body's install, even without an init owner.
      expect(fake.init).not.toHaveBeenCalled();
      expect(next.host.viewer.getPlugin('seam-pending')).toBeUndefined();
      expect(next.host.viewer.isPluginUserDisabled('seam-pending')).toBe(true);
      expect(fake.onModelLoaded).not.toHaveBeenCalled();
      expect(next.host.viewer.uiRegistry.getSlotComponents('toolbar-button')).toHaveLength(0);
      await fake.fire();
      expect(fake.init).not.toHaveBeenCalled();
      next.host.viewer.setPluginUserEnabled('seam-pending', true);
      await fake.fire();
      expect(fake.init).toHaveBeenCalledOnce();
      expect(next.host.viewer.isPluginDisabled('seam-pending')).toBe(false);
      expect(fake.onModelLoaded).toHaveBeenCalledOnce();
      expect(next.host.viewer.uiRegistry.getSlotComponents('toolbar-button')).toHaveLength(1);
    } finally { next.host.dispose(); first.host.dispose(); }
  });

  // RED at 9350a2eb1: the off change during import returns early.
  it('off during import prevents a body install and model delivery', async () => {
    const { host, loader } = setup();
    let resume!: (body: FeatureBody) => void;
    let started!: () => void;
    const importing = new Promise<void>(resolve => { started = resolve; });
    const body = new Promise<FeatureBody>(resolve => { resume = resolve; });
    const onModelLoaded = vi.fn();
    try {
      await host.load();
      loader.define({
        id: 'seam-importing', label: 'Importing', origin: 'community', activation: ['component:SeamPlugin'],
        load: () => { started(); return body; },
      });
      const pending = loader.ensureForComponentTypes(['SeamPlugin']);
      await importing;
      host.viewer.setPluginUserEnabled('seam-importing', false);
      resume({ activate: viewer => {
        viewer.use({ id: 'seam-importing', onModelLoaded, slots: [{ slot: 'toolbar-button', component: () => null }] }, 'core');
      } });
      await pending;
      expect(host.viewer.getPlugin('seam-importing')).toBeUndefined();
      expect(host.viewer.isPluginUserDisabled('seam-importing')).toBe(true);
      expect(onModelLoaded).not.toHaveBeenCalled();
      expect(host.viewer.uiRegistry.getSlotComponents('toolbar-button')).toHaveLength(0);
    } finally { host.dispose(); }
  });

  // RED at 9350a2eb1: imported pending intent is not queryable/resettable through events.
  it.each(['reset', 'on'] as const)('%s clears pending intent and the next trigger installs active', async action => {
    const { host, loader } = setup();
    const events: unknown[] = [];
    const off = host.viewer.on('plugins-changed', event => { events.push(event); });
    try {
      host.viewer.applyPersistedPluginOverrides(['seam-reset']);
      expect(host.viewer.getPluginUserDisabledIds().has('seam-reset')).toBe(true);
      if (action === 'reset') host.viewer.clearPluginUserOverrides();
      else host.viewer.setPluginUserEnabled('seam-reset', true);
      expect(host.viewer.getPersistedPluginOverrideIds()).toEqual([]);
      expect(host.viewer.isPluginUserDisabled('seam-reset')).toBe(false);
      expect(events).toContainEqual({ kind: 'user-enabled', id: 'seam-reset', pending: true });
      await host.load();
      const fake = declarePlugin(loader, 'seam-reset', 'component:SeamPlugin');
      await fake.fire();
      expect(host.viewer.isPluginDisabled('seam-reset')).toBe(false);
      expect(fake.onModelLoaded).toHaveBeenCalledOnce();
    } finally { off(); host.dispose(); }
  });

  // RED at 9350a2eb1: no pending event, query or defensive snapshot.
  it('reports pending intent changes once, without an installed plugin or body import', () => {
    const { host } = setup();
    const events: unknown[] = [];
    const off = host.viewer.on('plugins-changed', event => { events.push(event); });
    try {
      host.viewer.setPluginUserEnabled('seam-uninstalled', false);
      host.viewer.setPluginUserEnabled('seam-uninstalled', false);
      expect(events).toEqual([{ kind: 'user-disabled', id: 'seam-uninstalled', pending: true }]);
      expect(host.viewer.isPluginUserDisabled('seam-uninstalled')).toBe(true);
      expect(host.viewer.isPluginDisabled('seam-uninstalled')).toBe(false);
      const snapshot = host.viewer.getPluginUserDisabledIds();
      host.viewer.setPluginUserEnabled('seam-uninstalled', true);
      expect(snapshot.has('seam-uninstalled')).toBe(true);
      expect(host.viewer.getPluginUserDisabledIds().size).toBe(0);
      expect(events).toHaveLength(2);
    } finally { off(); host.dispose(); }
  });

  it('never applies a pending intent to a late core:true plugin', () => {
    const { host } = setup();
    try {
      host.viewer.applyPersistedPluginOverrides(['seam-infrastructure']);
      host.viewer.use({ id: 'seam-infrastructure', core: true }, 'core');
      expect(host.viewer.getPlugin('seam-infrastructure')).toBeDefined();
      expect(host.viewer.isPluginDisabled('seam-infrastructure')).toBe(false);
      expect(host.viewer.isPluginUserDisabled('seam-infrastructure')).toBe(false);
      expect(host.viewer.getPersistedPluginOverrideIds()).toEqual([]);
    } finally { host.dispose(); }
  });

  // RED at 9350a2eb1: define() does not publish plugin identity/switching policy.
  it('publishes the opt-in without loading and removes stale policy on re-define', async () => {
    const { host, loader } = setup();
    const load = vi.fn(async (): Promise<FeatureBody> => ({ activate() {} }));
    const def: FeatureDefinition = {
      id: 'seam-policy', label: 'Policy', origin: 'community', activation: ['component:SeamPlugin'],
      plugin: { id: 'different-plugin-id', userToggle: true }, load,
    };
    try {
      loader.define(def);
      expect(load).not.toHaveBeenCalled();
      expect(loader.statuses()[0].plugin).toEqual(def.plugin);
      await loader.ensureForComponentTypes(['SeamPlugin']);
      expect(loader.statuses()[0].plugin).toEqual(def.plugin);
      const { plugin: _plugin, ...informationOnly } = def;
      loader.define(informationOnly);
      expect(loader.statuses()[0].plugin).toBeUndefined();
    } finally { host.dispose(); }
  });
});
