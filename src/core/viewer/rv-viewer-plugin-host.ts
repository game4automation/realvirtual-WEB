// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../rv-viewer';
import type { PluginOrigin } from '../rv-viewer';
import type { RVViewerPlugin } from '../rv-plugin';
import type { ViewerEvents } from '../rv-viewer-events';
import type { LoadResult } from '../engine/rv-scene-loader';
import type { ModeId, ModePluginSets } from '../rv-mode-manager';
import { computeModePluginSets, pluginParticipatesInMode } from '../rv-mode-manager';
import { isPluginOverrideProtected } from '../plugin-overrides/rv-plugin-override-store';
import { loadExternalPlugin } from '../engine/rv-plugin-loader';
import { memoizeAsync, type MemoizedAsync } from '../rv-memoize-async';
import type { PluginContextImpl } from '../rv-plugin-context';
import { unregisterInspectorComponentGroups } from '../hmi/rv-inspector-component-group-registry';

/** Context per plugin object (plan-2235): teardown clears its node statuses; a re-registered id gets a new one. */
const pluginContexts = new WeakMap<RVViewerPlugin, PluginContextImpl>();

const STATUS_CLEARING_METHODS = new Set(['onModelCleared', 'onDeactivate', 'onModeDeactivate', 'dispose']);

/** Clear the node statuses the plugin set through its context. */
export function clearPluginStatus(plugin: RVViewerPlugin): void {
  const ctx = pluginContexts.get(plugin);
  if (typeof ctx?.clearStatus !== 'function') return; // partial test contexts
  try { ctx.clearStatus(); } catch (e) {
    console.error(`[RVViewer] Plugin '${plugin.id}' status cleanup error:`, e);
  }
}

export class PluginHost {
  /** Registration-site metadata, intentionally separate from plugin classes. */
  private _pluginOrigins = new Map<string, PluginOrigin>();
  /** Scoped fallback used while delegated plugin modules call use(). */
  private _defaultPluginOrigin: PluginOrigin | undefined;
  /** Cached: only plugins with onFixedUpdatePre, sorted by order. */
  private _prePlugins: RVViewerPlugin[] = [];
  /** Cached: only plugins with onFixedUpdatePost, sorted by order. */
  private _postPlugins: RVViewerPlugin[] = [];
  /** Lazily rebuilt defensive snapshots of _pre/_postPlugins — invalidated on
   *  register/enable/disable/remove so fixedUpdate never allocates per tick. */
  private _prePluginsSnapshot: readonly RVViewerPlugin[] | null = null;
  private _postPluginsSnapshot: readonly RVViewerPlugin[] | null = null;
  /** Session-scoped user overrides that mode reconciliation must not undo. */
  private _userDisabledIds = new Set<string>();
  /**
   * The persisted INTENT to keep a plugin switched off (plan-435 §2.9),
   * deliberately independent of the plugin registry.
   *
   * Includes user intent for plugins not installed yet. Applied by {@link use}
   * before retroactive model delivery; _userDisabledIds tracks installed teardown.
   */
  private _persistedUserDisabled = new Set<string>();
  /** Lazy plugin factories: ID → async import factory (code-split by Vite). */
  private _lazyFactories = new Map<string, () => Promise<{ default: unknown }>>();
  /** Shared in-flight resolution per lazy id (plan-652): parallel callers get ONE instance, a failure is retried. */
  private _lazyResolutions = new Map<string, MemoizedAsync<RVViewerPlugin | null>>();

  constructor(
    /** The viewer (short name: it prefixes ~900 accesses). Private members are read with bracket access. */
    private readonly v: RVViewer,
    private readonly callPlugin: (plugin: RVViewerPlugin, method: string, ...args: unknown[]) => void,
  ) {}

  use(plugin: RVViewerPlugin, origin?: PluginOrigin): void {
    // Core plugins discard persisted intent before the install gate reads it.
    if (plugin.core === true) this._persistedUserDisabled.delete(plugin.id);
    if (this.v.features?.mayInstall?.(plugin.id) === false) return;
    if (this.v['_plugins'].some((p) => p.id === plugin.id)) {
      console.warn(`[RVViewer] Plugin '${plugin.id}' already registered`);
      return;
    }
    this.v['_plugins'].push(plugin);
    const effectiveOrigin = origin ?? this._defaultPluginOrigin;
    if (effectiveOrigin !== undefined) this._pluginOrigins.set(plugin.id, effectiveOrigin);

    // Phase 4a of plan-182: Plugins können init?(viewer, context) implementieren um
    // den schmalen PluginContext statt vollem RVViewer zu erhalten. Optional & try/catch.
    if (typeof plugin.init === 'function') {
      const f = this.v.features, prev = f?._owner;
      if (f) f._owner = plugin.id;
      try {
        const context = this.v['_pluginContext'].forPlugin(plugin.id);
        pluginContexts.set(plugin, context);
        plugin.init(this.v, context);
      } catch (e) {
        console.error(`[RVViewer] Plugin '${plugin.id}' init error:`, e);
      } finally {
        if (f) f._owner = prev;
      }
    }

    // Insert into cached lists sorted by order
    const insertSorted = (list: RVViewerPlugin[], p: RVViewerPlugin) => {
      list.push(p);
      list.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
    };
    if (plugin.onFixedUpdatePre) insertSorted(this._prePlugins, plugin);
    if (plugin.onFixedUpdatePost) insertSorted(this._postPlugins, plugin);
    if (plugin.onBeforeFrame) insertSorted(this.v['_beforeFramePlugins'], plugin);
    if (plugin.onRender) insertSorted(this.v['_renderPlugins'], plugin);
    this.v['_invalidatePluginSnapshots']();

    this.v['_recomputePhysicsPluginActive']();

    // Auto-register UI slot entries if the plugin provides them
    if (plugin.slots && plugin.slots.length > 0) {
      this.v.uiRegistry.register(plugin);
    }

    // A persisted override for a LATE-registered plugin (plan-435 §2.9) is
    // applied here — BEFORE the retroactive delivery below, so the plugin
    // never builds anything up just to have it torn down again.
    if (this._persistedUserDisabled.has(plugin.id) && plugin.core !== true) {
      this.v.setPluginUserEnabled(plugin.id, false);
    }

    // Retroactive: if model already loaded, call onModelLoaded immediately (skip
    // disabled and mode-scoped plugins outside their mode — the mode transition
    // replays the missed call via enablePlugin()).
    if (this.v['_lastLoadResult'] && plugin.onModelLoaded && this.v['_isPluginEligibleForCurrentModel'](plugin)) {
      if (this.v['_disabledIds'].has(plugin.id) || !pluginParticipatesInMode(plugin, this.v.modes.activeMode)) {
        this.v['_missedModelLoad'].add(plugin.id);
        if (!pluginParticipatesInMode(plugin, this.v.modes.activeMode)) this.v.disablePlugin(plugin.id);
      } else {
        this.v['_deliverModelLoaded'](plugin, this.v['_lastLoadResult']);
      }
    }
    this.v.emit('plugins-changed', { kind: 'registered', id: plugin.id });
    return;
  }

  withDefaultOrigin<T>(origin: PluginOrigin, fn: () => T): T {
    const previous = this._defaultPluginOrigin;
    this._defaultPluginOrigin = origin;
    try {
      return fn();
    } finally {
      this._defaultPluginOrigin = previous;
    }
  }

  getPlugins(): readonly RVViewerPlugin[] {
    return this.v['_plugins'].slice();
  }

  getPluginOrigin(id: string): PluginOrigin {
    return this._pluginOrigins.get(id) ?? 'unknown';
  }

  isPluginDisabled(id: string): boolean {
    return this.v['_disabledIds'].has(id);
  }

  isPluginUserDisabled(id: string): boolean {
    return this._userDisabledIds.has(id) || this._persistedUserDisabled.has(id);
  }

  getPluginUserDisabledIds(): ReadonlySet<string> {
    return new Set([...this._userDisabledIds, ...this._persistedUserDisabled]);
  }

  shouldParticipate(plugin: RVViewerPlugin): boolean {
    return pluginParticipatesInMode(plugin, this.v.modes.activeMode);
  }

  setPluginUserEnabled(id: string, enabled: boolean): void {
    const plugin = this.v['_plugins'].find((candidate) => candidate.id === id);
    if (!plugin) {
      if (enabled) {
        if (!this._persistedUserDisabled.delete(id)) return;
      } else {
        if (this._persistedUserDisabled.has(id)) return;
        this._persistedUserDisabled.add(id);
      }
      this.v.emit('plugins-changed', { kind: enabled ? 'user-enabled' : 'user-disabled', id, pending: true });
      return;
    }
    const hasSlots = plugin.slots !== undefined && plugin.slots.length > 0;

    if (!enabled) {
      if (this._userDisabledIds.has(id)) return;
      this._userDisabledIds.add(id);
      this.v.features?.withdrawOwner?.(id);
      // Keep the persisted intent in step. `core` plugins are never persisted:
      // a reload must not be able to boot into a crippled viewer.
      if (plugin.core !== true) this._persistedUserDisabled.add(id);
      const activeMode = this.v.modes.activeMode;
      if (activeMode !== null && pluginParticipatesInMode(plugin, activeMode)) {
        this.callPlugin(plugin, 'onModeDeactivate', activeMode, this.v);
      }
      // Retroactive teardown. A present `onDeactivate` wins outright; only
      // without it does the model-cleared fallback run, and only when this
      // plugin actually received the current model. `_modelLoadedIds` is
      // cleared ONLY on that fallback branch — see the invariants on
      // RVViewerPlugin.onDeactivate.
      if (plugin.onDeactivate) {
        this.callPlugin(plugin, 'onDeactivate', this.v);
      } else if (this.v['_modelLoadedIds'].has(id)) {
        this.callPlugin(plugin, 'onModelCleared', this.v);
        this.v['_modelLoadedIds'].delete(id);
      }
      this.v.disablePlugin(id);
      clearPluginStatus(plugin);
      if (hasSlots) this.v.uiRegistry.unregister(id);
      unregisterInspectorComponentGroups(id);
      this.v.emit('plugins-changed', { kind: 'user-disabled', id });
      return;
    }

    if (!this._userDisabledIds.delete(id)) return;
    this._persistedUserDisabled.delete(id);
    this.v.features?.restoreOwner?.(id);
    // Slots come back BEFORE the lifecycle so an activate hook already sees
    // its own UI. `register()` is idempotent and restores the slot position.
    if (hasSlots) this.v.uiRegistry.register(plugin);
    if (this.v['_shouldParticipate'](plugin)) {
      this.v.enablePlugin(id);
      if (plugin.onActivate) {
        this.callPlugin(plugin, 'onActivate', this.v);
      } else if (
        this.v['_lastLoadResult']
        && !this.v['_modelLoadedIds'].has(id)
        && this.v['_isPluginEligibleForCurrentModel'](plugin)
      ) {
        // Fallback restore — but never hand a plugin a model that model's
        // own `rv_plugins` list excludes.
        this.v['_deliverModelLoaded'](plugin, this.v['_lastLoadResult']);
      }
      const activeMode = this.v.modes.activeMode;
      if (activeMode !== null && pluginParticipatesInMode(plugin, activeMode)) {
        this.callPlugin(plugin, 'onModeActivate', activeMode, this.v);
      }
    }
    this.v.emit('plugins-changed', { kind: 'user-enabled', id });
  }

  clearPluginUserOverrides(): void {
    for (const id of this.getPluginUserDisabledIds()) {
      this.v.setPluginUserEnabled(id, true);
    }
    this._persistedUserDisabled.clear();
  }

  applyPersistedPluginOverrides(ids: Iterable<string>): void {
    for (const id of ids) {
      if (isPluginOverrideProtected(id)) continue;
      const plugin = this.v['_plugins'].find((candidate) => candidate.id === id);
      if (plugin?.core === true) continue;
      this.v.setPluginUserEnabled(id, false);
    }
  }

  getPersistedPluginOverrideIds(): string[] {
    const ids: string[] = [];
    for (const id of this.getPluginUserDisabledIds()) {
      if (isPluginOverrideProtected(id)) continue;
      if (this.v['_plugins'].find((candidate) => candidate.id === id)?.core === true) continue;
      ids.push(id);
    }
    return ids;
  }

  getPlugin<T extends RVViewerPlugin>(id: string): T | undefined {
    return this.v['_plugins'].find((p) => p.id === id) as T | undefined;
  }

  collectBakeClaims(): {
    claims: Array<{ path: string; role: 'merge' | 'chunk'; pluginId: string }>;
    complete: boolean;
  } {
    const claims: Array<{ path: string; role: 'merge' | 'chunk'; pluginId: string }> = [];
    for (const p of this.v['_plugins']) {
      if (!p.bakeClaims) continue;
      try {
        for (const c of p.bakeClaims() ?? []) {
          if (c && typeof c.path === 'string' && c.path && (c.role === 'merge' || c.role === 'chunk')) {
            claims.push({ path: c.path, role: c.role, pluginId: p.id });
          }
        }
      } catch (e) {
        console.error(`[RVViewer] plugin '${p.id}' bakeClaims() failed:`, e);
      }
    }
    const set = { claims, complete: !(this.v.modelPluginManager?.hasDeferredModelPlugins() ?? false) };
    this.v['_lastBakeClaims'] = set.claims;
    return set;
  }

  disablePlugin(id: string): void {
    if (this.v['_disabledIds'].has(id)) return;
    this._prePlugins = this._prePlugins.filter(p => p.id !== id);
    this._postPlugins = this._postPlugins.filter(p => p.id !== id);
    this.v['_beforeFramePlugins'] = this.v['_beforeFramePlugins'].filter(p => p.id !== id);
    this.v['_renderPlugins'] = this.v['_renderPlugins'].filter(p => p.id !== id);
    this.v['_invalidatePluginSnapshots']();
    this.v['_disabledIds'].add(id);
    this.v['_recomputePhysicsPluginActive']();
    this.v.emit('plugins-changed', { kind: 'disabled', id });
  }

  enablePlugin(id: string): void {
    if (!this.v['_disabledIds'].has(id)) return;
    this.v['_disabledIds'].delete(id);
    const plugin = this.v['_plugins'].find(p => p.id === id);
    if (!plugin) return;

    const insertSorted = (list: RVViewerPlugin[], p: RVViewerPlugin) => {
      if (list.includes(p)) return; // defensive — avoid duplicates
      list.push(p);
      list.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
    };
    if (plugin.onFixedUpdatePre) insertSorted(this._prePlugins, plugin);
    if (plugin.onFixedUpdatePost) insertSorted(this._postPlugins, plugin);
    if (plugin.onBeforeFrame) insertSorted(this.v['_beforeFramePlugins'], plugin);
    if (plugin.onRender) insertSorted(this.v['_renderPlugins'], plugin);
    this.v['_invalidatePluginSnapshots']();
    this.v['_recomputePhysicsPluginActive']();

    // Replay a missed onModelLoaded exactly once (mode-driven re-activation).
    if (this.v['_missedModelLoad'].delete(id) && this.v['_lastLoadResult']) {
      this.v['_deliverModelLoaded'](plugin, this.v['_lastLoadResult']);
    }
    this.v.emit('plugins-changed', { kind: 'enabled', id });
  }

  pluginsForMode(from: ModeId | null, to: ModeId): ModePluginSets {
    return computeModePluginSets(
      this.v['_plugins'],
      (id) => this.v['_disabledIds'].has(id),
      from,
      to,
      (id) => this._userDisabledIds.has(id),
    );
  }

  removePlugin(id: string): boolean {
    const idx = this.v['_plugins'].findIndex(p => p.id === id);
    if (idx < 0) return false;
    const plugin = this.v['_plugins'][idx];
    if (plugin.core) {
      console.warn(`[RVViewer] Cannot remove core plugin '${id}' — use disablePlugin() instead`);
      return false;
    }
    callPlugin(plugin, 'dispose');
    const at = this.v['_plugins'].indexOf(plugin);
    if (at >= 0) this.v['_plugins'].splice(at, 1);
    this._prePlugins = this._prePlugins.filter(p => p.id !== id);
    this._postPlugins = this._postPlugins.filter(p => p.id !== id);
    this.v['_beforeFramePlugins'] = this.v['_beforeFramePlugins'].filter(p => p.id !== id);
    this.v['_renderPlugins'] = this.v['_renderPlugins'].filter(p => p.id !== id);
    this.v['_invalidatePluginSnapshots']();
    this.v['_disabledIds'].delete(id);
    this._userDisabledIds.delete(id);
    // Also drop the PERSISTED intent (plan-435): an explicit unregistration is
    // a deliberate act, and a re-registered plugin must not silently come back
    // switched off. Without this, `removePlugin()` + `use()` would resurrect
    // the override that `_userDisabledIds.delete` above just cleared.
    this._persistedUserDisabled.delete(id);
    this.v['_missedModelLoad'].delete(id);
    this.v['_modelLoadedIds'].delete(id);
    this._pluginOrigins.delete(id);
    this.v.uiRegistry.unregister(id);
    unregisterInspectorComponentGroups(id);
    this.v.contextMenu.unregister(id);
    // Re-evaluate physics plugin state
    this.v['_recomputePhysicsPluginActive']();
    this.v.emit('plugins-changed', { kind: 'removed', id });
    return true;
  }

  recomputePhysicsPluginActive(): void {
    this.v['_physicsPluginActive'] = this.v['_plugins'].some(
      (plugin) => plugin.handlesTransport && !this.v['_disabledIds'].has(plugin.id),
    );
  }

  isPluginEligibleForCurrentModel(plugin: RVViewerPlugin): boolean {
    const declared = this.v['_lastLoadResult']?.modelConfig?.plugins;
    return declared === undefined || this.v['_isInstallationWide'](plugin) || declared.includes(plugin.id);
  }

  isInstallationWide(plugin: RVViewerPlugin): boolean {
    return plugin.core === true || this._pluginOrigins.get(plugin.id) === 'extension';
  }

  registerLazy(id: string, factory: () => Promise<{ default: unknown }>): void {
    this._lazyFactories.set(id, factory);
    this._lazyResolutions.delete(id);
    return;
  }

  async resolvePlugin(id: string): Promise<RVViewerPlugin | null> {
    // 1. Already registered?
    const existing = this.v['_plugins'].find(p => p.id === id);
    if (existing) return existing;

    // 2. Lazy built-in? One shared resolution per id (memoizeAsync): two parallel
    //    callers must not instantiate the plugin twice; a failed import is retried next time.
    const factory = this._lazyFactories.get(id);
    if (factory) {
      let resolution = this._lazyResolutions.get(id);
      if (!resolution) {
        resolution = memoizeAsync(async () => {
          const mod = await factory();
          const PluginOrInstance = mod.default;
          const plugin = typeof PluginOrInstance === 'function'
            ? new (PluginOrInstance as new () => RVViewerPlugin)()
            : PluginOrInstance as RVViewerPlugin;
          if (!plugin || !plugin.id) throw new Error(`lazy plugin '${id}' has no default export with an id`);
          const already = this.v['_plugins'].find(p => p.id === plugin.id);
          if (already) return already;
          this.v.use(plugin, 'core');
          return plugin;
        });
        this._lazyResolutions.set(id, resolution);
      }
      try {
        return await resolution();
      } catch (e) {
        console.warn(`[RVViewer] Failed to load lazy plugin '${id}':`, e);
        return null;
      }
    }

    // 3. External plugin?
    const baseUrl = this.v['_currentModelUrl']
      ? this.v['_currentModelUrl'].substring(0, this.v['_currentModelUrl'].lastIndexOf('/'))
      : '.';
    // loadExternalPlugin returns PluginLoadable (plan-182 Phase 2 — avoids rv-viewer.ts
    // cycle). External plugins are RVViewerPlugin by convention; cast is safe here.
    const loadedPlugin = await loadExternalPlugin(id, baseUrl);
    if (loadedPlugin) {
      const plugin = loadedPlugin as RVViewerPlugin;
      this.v.use(plugin, 'project');
      return plugin;
    }

    // 4. Not found
    console.warn(`[RVViewer] Plugin '${id}' not found (not registered, no lazy factory, no external)`);
    return null;
  }

  // ─── Defensive Plugin Iteration (Phase 5 of plan-182) ────────────────────
  //
  // Snapshots protect against iterator-invalidation: a plugin that removes
  // itself during fixedUpdate() (via disablePlugin/removePlugin) would otherwise
  // mutate the array while we are iterating it. The snapshot is cached and only
  // rebuilt after a register/enable/disable/remove (which also invalidates it,
  // so the running iteration keeps its old copy) — no per-tick allocation.
  // Plugins registered mid-tick are still deferred to the next tick.

  snapshotPrePlugins(): readonly RVViewerPlugin[] {
    if (!this._prePluginsSnapshot) this._prePluginsSnapshot = this._prePlugins.slice();
    return this._prePluginsSnapshot;
  }

  snapshotPostPlugins(): readonly RVViewerPlugin[] {
    if (!this._postPluginsSnapshot) this._postPluginsSnapshot = this._postPlugins.slice();
    return this._postPluginsSnapshot;
  }

  invalidatePluginSnapshots(): void {
    this._prePluginsSnapshot = null;
    this._postPluginsSnapshot = null;
  }
}

export function callPlugin(
  plugin: RVViewerPlugin,
  method: string,
  ...args: unknown[]
): void {
  const fn = (plugin as unknown as Record<string, unknown>)[method];
  try {
    if (typeof fn === 'function') fn.apply(plugin, args);
  } catch (e) {
    console.error(`[RVViewer] Plugin '${plugin.id}' ${method} error:`, e);
  } finally {
    // Reuse the context's viewer link so direct disposal needs no event or second owner map.
    if (method === 'dispose') pluginContexts.get(plugin)?.['_viewer']?.features?.release?.(plugin.id);
    if (STATUS_CLEARING_METHODS.has(method)) clearPluginStatus(plugin);
    if (method === 'onDeactivate' || method === 'dispose') {
      // Disposal also runs without a plugins-changed event (viewer shutdown),
      // and cleanup must still happen when the plugin's hook is absent or throws.
      // NOT on onModeDeactivate: registrations made in init/onActivate outlive a mode
      // switch; a plugin that registers in onModeActivate releases through its disposer.
      pluginContexts.get(plugin)?.releaseBehaviors?.(method === 'dispose');
    }
  }
}
