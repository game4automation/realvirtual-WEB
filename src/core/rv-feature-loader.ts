// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-feature-loader.ts — the one place a feature's code is activated (plan-652).
 *
 * A feature is a manifest key of `tier-manifest.json` (`asset-editor`, `des`, …).
 * Startup features are registered at boot exactly as before; the loader only
 * WATCHES them (`recordStartup`), so the console and `web_status.features` say
 * which feature cost how much. On-demand features are DECLARED by a small stub
 * (`define`) and their body is imported the first time a trigger asks for it
 * (`ensure`) — a mode switch, a component type in a model, a command.
 *
 * Every activation is visible: a `[feature]` console line, a
 * `performance.measure('rv:feature.<id>')`, a status row (DevTools, MCP), a
 * loading hint after 300 ms for a user-triggered load and a Problems entry
 * with a retry when it fails. The loader is React-free and knows no feature id.
 *
 * Hot path: an active feature answers synchronously (`isActive`,
 * `isModeReady`); `ensure` of an active feature resolves without any import.
 */

import type { RVViewer, PluginOrigin } from './rv-viewer';
import type { CapabilityKey } from './rv-capabilities';
import { memoizeAsync, type MemoizedAsync } from './rv-memoize-async';
import { isReleased } from './rv-release-gate';
import { FeatureLoadState, type FeatureState, type FeatureStatus, type FeatureTrigger } from './rv-feature-load-state';
import type { RunHooks, RunPreparation } from './sim-run-preparation';
import { reportProblem, clearProblem } from './hmi/problems-store';
import type { DeferredComponentHandler } from './engine/rv-component-types';
import { importChunk, canRetryChunk, type ChunkImportState } from './rv-chunk-import';
import { exportProviderRegistry, type RegisterExportProvider } from './export/rv-export-provider';
import { declaredFormatsSwitchedOff, importFormatRegistry } from './import/rv-import-formats';
import type { ImportFormatDeclaration } from './import/rv-import-format-types';
import type { ExportOwner } from './export/rv-export-activation';
export { failedChunkUrl, withRetryQuery, FEATURE_MAX_RETRIES, FEATURE_RETRY_QUERY } from './rv-chunk-import';

export type { FeatureState, FeatureStatus, FeatureTrigger } from './rv-feature-load-state';

/** The body of an on-demand feature — what its chunk exports. */
export interface FeatureBody {
  /** Idempotent for retries; false declines activation and leaves it declared for the next trigger.
   * Export features receive a context scoped to this activation's owner. */
  activate(viewer: RVViewer, context?: import('./rv-plugin-context').PluginContext): void | false | Promise<void | false>;
}

/** What a stub declares about an on-demand feature. */
export interface FeatureDefinition {
  /** == manifest key. */
  id: string;
  /** Release gate id from release-gates.json. An unreleased feature is undeclared.
   * Gates are build constants. Closing one on an active feature does not deactivate its body. */
  gate?: string;
  /** UI text of the loading hint ("Editor", "DES simulation"). */
  label: string;
  /** Short component description available without importing the body. */
  description?: string;
  /** Opt-in for plugin intent controls; omit for information-only feature rows. */
  plugin?: FeatureStatus['plugin'];
  /** From the manifest; `mode:<id>` / `component:<type>` / `command:<id>` / `scene:ready`. */
  activation: FeatureTrigger[];
  /** Each key adds a capability:<key> trigger. If another plugin provides the service,
   * def.plugin.id must name that plugin so pending requests detect its release.
   * Without it, the loader assumes the provider has the feature id. */
  provides?: readonly CapabilityKey[];
  /** Component triggers whose activation registers an `authorable: true` factory. */
  authorableComponents?: readonly string[];
  /** File formats available before the body loads; pure data in register.ts. */
  importFormats?: readonly ImportFormatDeclaration[];
  /**
   * The feature supplies nothing but its importFormats: when every declared format
   * is switched off at define time, it is not declared on demand.
   */
  importOnly?: true;
  /** Menu entries available before the body loads; pure data in register.ts. */
  exports?: readonly { id: string; label: string; order: number }[];
  /** Feature provenance for status; a community body installs plugins with core origin. */
  origin: PluginOrigin | 'community';
  /** A failed component prescan may continue with the public fallback. Explicit ensure still rejects. */
  optional?: boolean;
  /** Problem code for activation failures (defaults to feature-load-failed). */
  failureCode?: string;
  /** `() => import('./X.body')` — the only reference to the body. */
  load: () => Promise<FeatureBody>;
}

/** UI seams of the loader — injectable so tests and the embed viewer run without the HMI. */
export interface FeatureLoaderHooks {
  showHint?(message: string): void;
  hideHint?(): void;
  /** Chunk bytes per feature id (from `feature-chunks.json`), when known. */
  bytesOf?(id: string): number | null;
}

/** Delay before the loading hint shows (ms) — a fast activation shows nothing. */
export const FEATURE_HINT_DELAY_MS = 300;
/** Minimum time the hint stays up once shown (ms) — no flash. */
export const FEATURE_HINT_MIN_MS = 400;
/** Problem code of a failed activation; the id is `feature-load-failed:<id>`. */
export const FEATURE_LOAD_FAILED = 'feature-load-failed';
/** Command id of the retry action the Problems entry offers. */
export const FEATURE_RETRY_COMMAND = 'feature.retry';
/** Command id of the reload action, offered when a retry cannot re-fetch the chunk. */
export const FEATURE_RELOAD_COMMAND = 'feature.reload';

const USER_TRIGGERS = (t: FeatureTrigger): boolean =>
  t.startsWith('mode:') || t.startsWith('command:');

interface Entry extends ChunkImportState {
  owner?: string;
  declined?: boolean;
  def: FeatureDefinition;
  body: MemoizedAsync<FeatureBody>;
  activation: Promise<void> | null;
  reportWhen: Set<() => boolean>;
  exportOwner?: ExportOwner;
}

//! Activates features on demand and makes every activation visible.
export class FeatureLoader {
  /** Synchronous init owner; the host saves/restores it for nested installs. */
  _owner?: string;
  private readonly _runRegistry = {
    def: { load: () => import('./rv-run-preparation-registry') }, failedUrl: null as string | null, retries: 0, importFailures: 0,
  };
  /** Deferred code registry; see RunHooks for adoption and lifetime. */
  readonly runHooks: RunHooks = { pending: new Map(), registry: null };
  /** All code ready, independent of run completeness; see RunHooks. */
  get runCodeReady(): boolean { return !this.runHooks.pending.size || this.runHooks.registry?.ready === true; }
  /** Unique registration with plugin teardown; see RegisterRunPreparation. */
  addRunHook(id: string, hook: RunPreparation, owner?: string): () => void {
    const { pending, registry } = this.runHooks;
    if (pending.has(id)) throw new Error(`Duplicate run preparation: ${id}`);
    const entry = { hook, unregister: registry?.register(id, hook) };
    pending.set(id, entry);
    const off = this._viewer?.on('plugins-changed', event => {
      if (event.id === owner && /disabled|removed/.test(event.kind)) release();
    });
    const release = (): void => {
      off?.();
      if (pending.get(id) !== entry) return;
      pending.delete(id);
      entry.unregister?.();
    };
    return release;
  }
  /** Await code, reporting retryable failures; see RunPreparation.preload. */
  async preloadAll(): Promise<void> {
    if (!this.runHooks.pending.size) return;
    try {
      if (!this.runHooks.registry) {
        const module = await this._importBody(this._runRegistry);
        module.preparationRegistry(this.runHooks);
      }
      await this.runHooks.registry?.preloadAll();
    } catch (error) {
      reportProblem({ id: 'run-preload:registry', code: 'run-preload', severity: 'error', title: 'Preload registry', detail: String(error) });
    }
  }
  private readonly _viewer: RVViewer | null;
  private readonly _hooks: FeatureLoaderHooks;
  private _entries = new Map<string, Entry>();
  private readonly _activating = new Set<Entry>();
  private readonly _parked = new Map<string, FeatureDefinition[]>();
  private readonly _gateSuppressed = new Set<string>();
  private readonly _order = new Map<string, number>();
  private _nextOrder = 0;
  private readonly _state = new FeatureLoadState(id => this._orderKey(id));
  /** Unregister functions of the mode enter guards a definition installed. */
  private readonly _guardOffs = new Map<string, Array<() => void>>();
  /** Activations started and not yet settled — see {@link hasActivationsInFlight}. */
  private _inFlight = 0;
  private _hintCount = 0;
  private _hintShownAt = 0;
  private _bootSummaryLogged = false;
  private _sceneGeneration = 0;

  constructor(viewer: RVViewer | null, hooks: FeatureLoaderHooks = {}) {
    this._viewer = viewer;
    this._hooks = hooks;
    // Join the existing scene-ready contract after a real load, never at empty boot.
    // Invalidating synchronously also guards a body import that outlives its document.
    viewer?.on?.('model-cleared', () => { ++this._sceneGeneration; });
    viewer?.sceneLoadGate?.onLoadingChanged?.(loading => { if (loading) ++this._sceneGeneration; });
    const sceneLoaded = (): void => {
      const generation = ++this._sceneGeneration;
      const current = (): boolean => generation === this._sceneGeneration;
      void viewer!.whenSceneReady().then(async () => {
        if (!current()) return;
        for (const id of this._idsFor('scene:ready')) {
          if (!current()) return;
          try { await this.ensure(id, 'scene:ready', current); }
          catch { /* ensure reports current-document failures with a retry. */ }
        }
      });
    };
    viewer?.on?.('model-loaded', sceneLoaded);
    viewer?.on?.('scene-loaded', sceneLoaded);
    viewer?.on?.('plugins-changed', event => {
      const entry = this._entries.get(event.id);
      if (!entry) return;
      if (event.kind.endsWith('disabled') || event.kind === 'removed') importFormatRegistry.removeOwner(event.id);
      else if (event.kind.endsWith('enabled')) importFormatRegistry.declare(event.id, entry.def.importFormats ?? []);
      if (!entry.def.exports) return;
      if (event.kind.endsWith('disabled') || event.kind === 'removed') {
        exportProviderRegistry.removeOwner(event.id);
      } else if (event.kind.endsWith('enabled')) this._declareExports(entry);
    });
  }

  /** Captured by the plugin context during activation, with that feature as owner. */
  exportRegistration(owner: string): RegisterExportProvider {
    return exportProviderRegistry.owners.get(owner)?.registrar?.() ?? (() => () => {});
  }

  private _declareExports(entry: Entry): void {
    const { id, exports } = entry.def;
    if (exportProviderRegistry.owners.has(id)) return;
    if (exports) entry.exportOwner = exportProviderRegistry.declare(id, exports,
      (trigger, current) => this.ensure(id, trigger, current),
      () => { if (this._entries.get(id) === entry) this._state.patch(id, { state: 'declared' }); });
  }

  // ── Declaration ──────────────────────────────────────────────────────

  private _orderKey(id: string): number {
    if (!this._order.has(id)) this._order.set(id, this._nextOrder++);
    return this._order.get(id)!;
  }

  //! Declares an on-demand feature (called by its stub). A second define replaces the first.
  define(def: FeatureDefinition): void {
    const { id } = def;
    if (def.gate !== undefined && !isReleased(def.gate)) {
      this._gateSuppressed.add(id);
      for (const [owner, defs] of this._parked) {
        const remaining = defs.filter(parked => parked.id !== id);
        if (remaining.length) this._parked.set(owner, remaining);
        else this._parked.delete(owner);
      }
      this._withdraw(id);
      // Unlike importOnly, a gate also hides a standalone startup row.
      // A synchronous listener can already have declared a replacement.
      if (this._gateSuppressed.has(id)) this._state.remove(id);
      if (!this._entries.has(id)) this._order.delete(id);
      return;
    }
    this._gateSuppressed.delete(id);
    if (def.importOnly && declaredFormatsSwitchedOff(def.importFormats ?? [])) {
      this._withdraw(def.id);
      if (!this._entries.has(def.id)) this._order.delete(def.id);
      return;
    }
    // Keep trigger dispatch and the status row on the same definition. A parked
    // definition can pass through define again, so add each trigger only once.
    if (def.provides?.length) {
      const triggers = new Set(def.activation);
      for (const key of def.provides) triggers.add(`capability:${key}`);
      def = { ...def, activation: [...triggers] };
    }
    this._guardOffs.get(def.id)?.forEach(off => off());
    this._guardOffs.delete(def.id);
    const entry: Entry = { def, owner: this._owner, body: null as unknown as MemoizedAsync<FeatureBody>, activation: null, reportWhen: new Set(), failedUrl: null, retries: 0, importFailures: 0 };
    entry.body = memoizeAsync(() => this._importBody(entry));
    exportProviderRegistry.removeOwner(def.id);
    const restoring = this._order.has(def.id) && !this._entries.has(def.id);
    this._orderKey(def.id);
    this._entries.set(def.id, entry);
    if (restoring) this._entries = new Map([...this._entries].sort(([a], [b]) => this._orderKey(a) - this._orderKey(b)));
    this._installModeGuards(def);
    const prev = this._state.get(def.id);
    this._state.patch(def.id, {
      label: def.label,
      activation: [...def.activation],
      state: !def.exports && !def.provides?.length && prev?.state === 'active' ? 'active' : 'declared',
      bytes: this._bytes(def.id),
      origin: def.origin,
      plugin: def.plugin,
    });
    this._declareExports(entry);
    importFormatRegistry.declare(def.id, def.importFormats ?? []);
  }

  /** User deactivation parks definitions; imports and activations lose their lifetime. */
  withdrawOwner(owner: string): void {
    const defs = this._parked.get(owner) ?? [];
    this._parked.set(owner, defs);
    for (const [id, e] of this._entries) if (e.owner === owner) {
      defs.push(e.def);
      this._withdraw(id);
    }
  }

  /** Restore declarations before the host restores slots and lifecycle hooks. */
  restoreOwner(owner: string): void {
    const defs = this._parked.get(owner) ?? [];
    this._parked.delete(owner);
    const prev = this._owner;
    this._owner = owner;
    try { for (const def of defs) if (!this._entries.has(def.id)) this.define(def); }
    finally { this._owner = prev; }
  }

  /** Final release also forgets definitions parked by user deactivation. */
  release(owner: string): void {
    this.withdrawOwner(owner);
    for (const def of this._parked.get(owner) ?? []) if (!this._entries.has(def.id)) this._order.delete(def.id);
    this._parked.delete(owner);
  }

  /** Host-side install gate: bodies always receive the real viewer. */
  mayInstall(pluginId: string): boolean {
    const matches = (def: FeatureDefinition) => (def.plugin?.id ?? def.id) === pluginId;
    const current = [...this._entries.values()].filter(e => matches(e.def));
    const parked = [...this._parked.values()].some(defs => defs.some(matches));
    const obsolete = [...this._activating].some(e => matches(e.def));
    // Plugins no feature maps to keep the host's own rules (persisted intent installs, then disables).
    if (!current.length && !parked && !obsolete) return true;
    const viewer = this._viewer;
    const blocked = !!viewer?.isDisposed || !!viewer?.isPluginUserDisabled?.(pluginId)
      || (current.length > 0
        ? current.some(e => e.owner !== undefined && viewer?.isPluginUserDisabled?.(e.owner))
        : true);
    // Only a refused install marks matching activations as declined.
    if (blocked) for (const entry of this._activating) if (matches(entry.def)) entry.declined = true;
    return !blocked;
  }

  private _withdraw(id: string): void {
    // Delete before registry invalidation; preserve a standalone startup row.
    const had = this._entries.delete(id);
    this._guardOffs.get(id)?.forEach(off => off());
    this._guardOffs.delete(id);
    importFormatRegistry.removeOwner(id);
    exportProviderRegistry.removeOwner(id);
    // Synchronous listeners may define a replacement; leave its metadata intact.
    if (had && !this._entries.has(id)) this._state.remove(id);
  }

  //! True when a feature was declared on demand or recorded at startup.
  isDeclared(id: string): boolean {
    return this._entries.has(id) || this._state.get(id) !== undefined;
  }

  //! True only for a definition, including after activation; startup status rows do not count.
  isOnDemand(id: string): boolean {
    return this._entries.has(id);
  }

  //! True when the feature's code is active. Synchronous — the fast path.
  isActive(id: string): boolean {
    return this._state.get(id)?.state === 'active';
  }

  // ── Activation ───────────────────────────────────────────────────────

  //! Loads and activates a declared feature; parallel calls share one load, a failure is not cached.
  //! `isCurrent` guards document diagnostics; the activated code remains cached across documents.
  ensure(id: string, trigger: FeatureTrigger, isCurrent: () => boolean = () => true): Promise<void> {
    if (this.isActive(id)) return Promise.resolve();
    const entry = this._entries.get(id);
    if (!entry) {
      return Promise.reject(new Error(`[feature] unknown feature "${id}"`));
    }
    // Code activation is shared across documents; document diagnostics are only
    // published while at least one requesting document is still current.
    entry.reportWhen.add(isCurrent);
    if (entry.activation) return entry.activation;
    // plan-673: counted BEFORE `_activate` is called, not after it returns.
    // `_activate` is an async method, so its prologue — including the
    // `state: 'loading'` patch that notifies every status subscriber — runs
    // SYNCHRONOUSLY inside this call. A subscriber that answered
    // `hasActivationsInFlight()` from `entry.activation` would therefore be
    // told "nothing is loading" by the very notification that says one is,
    // and an operator panel waiting for this feature's signals gave up right
    // there (measured as a failing test, not reasoned about).
    this._inFlight++;
    const settle = (): void => {
      entry.activation = null;
      entry.reportWhen.clear();
      // And SAY so. `_activate` publishes its final `active` / `failed` patch
      // while this activation still counts as in flight (we are a `then`
      // callback of it), so without this second notification the moment
      // "nothing is loading any more" would never be announced — and a waiting
      // consumer would wait for ever instead of passing its verdict.
      if (--this._inFlight === 0) this._state.notify();
    };
    const run = this._activate(entry, trigger);
    entry.activation = run;
    run.then(settle, settle);
    return run;
  }

  /** Entry identity also detects replacement during import, even if the stub reuses def. */
  capabilityEntry(key: CapabilityKey): Pick<Entry, 'def'> | undefined {
    for (const e of this._entries.values()) if (e.def.provides?.includes(key)) return e;
  }

  //! Ensures every feature declaring this trigger, in declaration order; failures propagate.
  async ensureForTrigger(trigger: FeatureTrigger): Promise<void> {
    for (const [id, e] of [...this._entries]) {
      if (e.def.activation.includes(trigger) && this._entries.get(id) === e) await this.ensure(id, trigger);
    }
  }

  //! Ensures every feature that declares `mode:<mode>`; no-op when none does.
  async ensureForMode(mode: string): Promise<void> {
    await this.ensureForTrigger(`mode:${mode}`);
    if (mode === 'des' && !this.runCodeReady) await this.preloadAll();
  }

  //! Synchronous: true when no feature is needed for the mode or all of them are active.
  isModeReady(mode: string): boolean {
    return this._idsFor(`mode:${mode}`).every((id) => this.isActive(id));
  }

  //! Ensures every feature that declares `component:<type>` for one of the given types.
  async ensureForComponentTypes(types: Iterable<string>): Promise<void> {
    const wanted = new Map<Entry, FeatureTrigger>();
    for (const type of types) {
      const trigger = `component:${type}` as const;
      for (const e of this._entries.values()) {
        if (e.def.activation.includes(trigger) && !wanted.has(e)) wanted.set(e, trigger);
      }
    }
    for (const [e, trigger] of wanted) {
      const { id, optional } = e.def;
      if (this._entries.get(id) !== e) continue;
      try { await this.ensure(id, trigger); }
      catch (error) {
        if (!optional) throw error;
      }
    }
    if (!this.runCodeReady) await this.preloadAll();
  }

  //! plan-2695: after a synchronous runtime construction (authoring, undo, replay), starts every
  //! declared, inactive feature a component type triggers, without waiting. Construction and op
  //! history never depend on it; a failed load shows only as the feature's status row.
  startForComponentTypes(types: Iterable<string>): void {
    for (const raw of types) {
      const trigger = `component:${raw.replace(/_\d+$/, '')}` as FeatureTrigger;
      for (const [id, entry] of this._entries) {
        if (entry.def.activation.includes(trigger) && !this.isActive(id)) this.ensure(id, trigger).catch(() => { /* status row */ });
      }
    }
  }

  //! The declared, NOT active feature a component type activates, or null (synchronous).
  pendingFeatureForComponentType(type: string): string | null {
    const trigger = `component:${type}` as FeatureTrigger;
    for (const [id, entry] of this._entries) {
      if (entry.def.activation.includes(trigger) && !this.isActive(id)) return id;
    }
    return null;
  }

  /** Register metadata, including for active features; never imports a body. */
  descriptionForComponentType(type: string): string | null {
    for (const entry of this._entries.values()) {
      if (entry.def.activation.includes(`component:${type}`) && entry.def.description) return entry.def.description;
    }
    return null;
  }

  //! The `component:<type>` trigger types of declared, NOT active features (the prescan's filter).
  pendingComponentTriggerTypes(): Set<string> {
    const types = new Set<string>();
    for (const [id, entry] of this._entries) {
      if (this.isActive(id)) continue;
      for (const t of entry.def.activation) if (t.startsWith('component:')) types.add(t.slice('component:'.length));
    }
    return types;
  }

  //! Explicitly authorable component triggers of declared, NOT active features.
  pendingAuthorableComponentTypes(): Set<string> {
    const types = new Set<string>();
    for (const [id, entry] of this._entries) {
      if (this.isActive(id)) continue;
      for (const type of entry.def.authorableComponents ?? []) {
        if (entry.def.activation.includes(`component:${type}`)) types.add(type);
      }
    }
    return types;
  }

  /**
   * True while at least one feature activation is IN FLIGHT (plan-673).
   *
   * Not "something is still declared": `declared` is the resting state of every
   * on-demand feature this build knows and would never clear. This is the
   * narrower fact — somebody called {@link ensure} and the chunk, or the
   * `activate()` behind it, has not settled yet — which is what a consumer
   * needs that must distinguish "the thing I am waiting for is still coming"
   * from "it is never coming". Changes are announced through {@link subscribe}
   * (the status row moves `loading` → `active` / `failed`).
   */
  hasActivationsInFlight(): boolean {
    return this._inFlight > 0;
  }

  //! True while at least one declared feature with a `component:` trigger is not active.
  hasPendingComponentFeatures(): boolean {
    for (const [id, entry] of this._entries) {
      if (!this.isActive(id) && entry.def.activation.some((t) => t.startsWith('component:'))) return true;
    }
    return false;
  }

  /**
   * The safety net of the synchronous build entries (plan-652 §2.4.3 #3): a type of a
   * declared, inactive feature starts its activation and warns once per type; with a
   * `retry` the component is built after the activation, without one a Problems entry
   * says the component appears with the next build.
   */
  deferredComponentHandler(): DeferredComponentHandler {
    const warned = new Set<string>();
    // Types whose activation a synchronous build started and that has not settled (plan-2397 second rework, D).
    const activating = new Map<string, number>();
    return {
      anyDeferred: () => this.hasPendingComponentFeatures(),
      isActivating: (type) => activating.has(type),
      activationState: (type) => {
        for (const [id, entry] of this._entries) if (entry.def.activation.includes(`component:${type}`)) return this._state.get(id)?.state;
        return undefined;
      },
      isDeferred: (type) => this.pendingFeatureForComponentType(type) !== null,
      defer: (type, where, retry) => {
        const id = this.pendingFeatureForComponentType(type);
        if (!id) return;
        // An awaited prescan already chose the fallback. A synchronous placement
        // build must not retry an optional failure after bake (plugins 9).
        if (this._entries.get(id)?.def.optional && this._state.get(id)?.state === 'failed') return;
        if (!warned.has(type)) {
          warned.add(type);
          console.warn(`[feature] ${type} needs ${id} — activate before construction (${where})`);
          if (!retry) {
            reportProblem({
              id: `feature-late-component:${type}`,
              severity: 'warning',
              code: 'feature-late-component',
              title: `${type} built before ${this._entries.get(id)?.def.label ?? id} was loaded`,
              detail: `A ${type} component was added while the feature "${id}" was not active yet (${where}). `
                + 'The feature is loading now; the component appears with the next load of this model.',
            });
          }
        }
        activating.set(type, (activating.get(type) ?? 0) + 1);
        const settle = (): void => {
          const left = (activating.get(type) ?? 1) - 1;
          if (left > 0) activating.set(type, left); else activating.delete(type);
        };
        this.ensure(id, `component:${type}` as FeatureTrigger).then(
          () => { try { if (retry) retry(); } finally { settle(); } },
          () => { settle(); /* ensure() reported the failure */ },
        );
      },
    };
  }

  //! Imports a feature's body without activating it (intent prefetch). A failure resets the cache.
  preload(id: string): void {
    const entry = this._entries.get(id);
    if (!entry || this.isActive(id)) return;
    entry.body().catch(() => { /* memoizeAsync already forgot it; ensure() reports */ });
  }

  //! Watches one eager startup registration: times it and publishes it as an active feature.
  async recordStartup(id: string, run: () => Promise<void>): Promise<void> {
    const startedAt = now();
    // The adapter must run even when hidden. It can change the gate decision itself.
    if (!this._gateSuppressed.has(id)) {
      this._state.patch(id, { state: 'loading', trigger: 'startup', startedAt, activation: ['startup'] });
    }
    try {
      await run();
    } catch (error) {
      const ms = round(now() - startedAt);
      if (!this._gateSuppressed.has(id)) this._state.patch(id, { state: 'failed', ms, error: messageOf(error) });
      throw error;
    }
    const ms = round(now() - startedAt);
    // An on-demand feature's adapter is only its STUB: it declared the feature
    // (define) and loaded none of its body. It stays `declared` until a trigger
    // activates it — marking it active here would skip that load for good.
    const entry = this._entries.get(id);
    if (entry) {
      if (this._state.get(id)?.state !== 'active') {
        this._state.patch(id, { state: 'declared', trigger: undefined, startedAt: undefined, ms: undefined });
      }
      console.debug(`[feature] ${id} declared on demand (${entry.def.activation.join(', ')}) · stub ${ms} ms`);
      return;
    }
    if (!this._gateSuppressed.has(id)) {
      this._measure(id, startedAt);
      this._state.patch(id, { state: 'active', ms, bytes: this._bytes(id) });
      console.debug(`[feature] ${id} ← startup · ${ms} ms`);
    }
  }

  //! Logs one `[boot] features: …` line — once per loader.
  logBootSummary(): void {
    if (this._bootSummaryLogged) return;
    this._bootSummaryLogged = true;
    const rows = this._state.snapshot();
    const startup = rows.filter((r) => r.trigger === 'startup');
    const deferred = rows.filter((r) => r.state === 'declared');
    const total = startup.reduce((sum, r) => sum + (r.ms ?? 0), 0);
    const top = [...startup].sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0)).slice(0, 3)
      .map((r) => `${r.id} ${r.ms} ms`).join(', ');
    console.info(`[boot] features: startup ${startup.length} (${round(total)} ms${top ? `; ${top}` : ''}) · deferred ${deferred.length}`);
  }

  // ── Status ───────────────────────────────────────────────────────────

  //! All feature rows, in declaration order; identity stable until the next change.
  statuses(): readonly FeatureStatus[] {
    return this._state.snapshot();
  }

  //! Subscribes to status changes; returns the unsubscribe function.
  subscribe(cb: () => void): () => void {
    return this._state.subscribe(cb);
  }

  // ── Internals ────────────────────────────────────────────────────────

  /**
   * One ModeManager enter guard per `mode:<id>` trigger (plan-652 section 2.4.4): synchronous
   * `true` once the mode's features are active, else it loads them and lets the switch
   * through on success. A failed load answers `false` - the old mode stays; `ensure`
   * already reported the failure (Problems entry with retry).
   */
  private _installModeGuards(def: FeatureDefinition): void {
    const modes = this._viewer?.modes as
      | { registerEnterGuard?: (mode: string, guard: () => boolean | Promise<boolean>) => () => void }
      | undefined;
    if (!modes || typeof modes.registerEnterGuard !== 'function') return;
    const offs: Array<() => void> = [];
    for (const trigger of def.activation) {
      if (!trigger.startsWith('mode:')) continue;
      const mode = trigger.slice('mode:'.length);
      offs.push(modes.registerEnterGuard(mode, () => {
        if (this.isModeReady(mode) && (mode !== 'des' || this.runCodeReady)) return true;
        return this.ensureForMode(mode).then(() => true, () => false);
      }));
    }
    this._guardOffs.set(def.id, offs);
  }

  private _idsFor(trigger: FeatureTrigger): string[] {
    const ids: string[] = [];
    for (const [id, entry] of this._entries) {
      if (entry.def.activation.includes(trigger)) ids.push(id);
    }
    return ids;
  }

  private _importBody<T>(entry: ChunkImportState & { def: { load(): Promise<T> } }): Promise<T> {
    // Forward the recovery promise directly: an async wrapper adds turns to
    // deferred mode entry even when the feature body has already arrived.
    return importChunk(entry, () => entry.def.load());
  }

  private async _activate(entry: Entry, trigger: FeatureTrigger): Promise<void> {
    const { id, label } = entry.def;
    const live = () => this._entries.get(id) === entry;
    entry.declined = false;
    this._activating.add(entry);
    const startedAt = now();
    this._state.patch(id, { state: 'loading', trigger, startedAt, error: undefined });
    const hintTimer = USER_TRIGGERS(trigger) ? setTimeout(() => this._showHint(label), FEATURE_HINT_DELAY_MS) : null;
    const exportOwner = entry.exportOwner;
    try {
      const body = await entry.body();
      if (!live()) return;
      // A background import may outlive its document or be undone. Keep the
      // module cached, but do not deliver its activation to an obsolete model.
      if (![...entry.reportWhen].some(current => current())) {
        if (live()) this._state.patch(id, { state: 'declared', ms: round(now() - startedAt) });
        return;
      }
      if (!this._viewer) throw new Error('FeatureLoader has no viewer to activate into');
      const viewer = this._viewer;
      let activated: void | boolean;
      if (exportOwner) {
        const { activateFeatureExports } = await import('./export/rv-export-activation');
        if (!live()) return;
        activated = await activateFeatureExports(exportOwner, body, viewer, entry.reportWhen, this);
      } else activated = await body.activate(viewer);
      if (!live()) return;
      const declined = entry.declined && !viewer.getPlugin(entry.def.plugin?.id ?? id);
      if (activated === false || declined) {
        this._state.patch(id, { state: 'declared', ms: round(now() - startedAt) });
        clearProblem(`${entry.def.failureCode ?? FEATURE_LOAD_FAILED}:${id}`);
        return;
      }
    } catch (error) {
      if (!live()) return;
      if (exportOwner?.current?.() === false) throw error;
      const ms = round(now() - startedAt);
      // A rejected import is already forgotten by memoizeAsync; a throwing activate()
      // keeps the module (its steps are idempotent, a retry continues).
      this._state.patch(id, { state: 'failed', ms, error: messageOf(error) });
      // Retry re-imports (with a cache-bust query when the error named the chunk URL) and
      // is offered for the first FEATURE_MAX_RETRIES failed imports; a throwing activate()
      // keeps the module and can always retry. After that — e.g. a failed STATIC
      // dependency of the chunk, which stays failed in the module map — only Reload helps.
      const canRetry = entry.body.pending || canRetryChunk(entry);
      console.error(`[feature] ${id} ← ${trigger} failed after ${ms} ms:`, error);
      const code = entry.def.failureCode ?? FEATURE_LOAD_FAILED;
      if ([...entry.reportWhen].some(current => current())) reportProblem({
        id: `${code}:${id}`,
        severity: 'error',
        code,
        title: `Could not load ${label}`,
        detail: `Loading the feature "${id}" (${trigger}) failed: ${messageOf(error) || 'unknown error'}. `
          + (canRetry ? 'Retry, or reload the page if a new version was deployed.' : 'Reload the page — your work is kept by the autosave.'),
        action: canRetry
          ? { label: 'Retry', commandId: FEATURE_RETRY_COMMAND, args: { id } }
          : { label: 'Reload', commandId: FEATURE_RELOAD_COMMAND, args: {} },
      });
      throw error;
    } finally {
      this._activating.delete(entry);
      if (hintTimer !== null) clearTimeout(hintTimer);
      this._hideHint();
    }
    if (!live()) return;
    const ms = round(now() - startedAt);
    const bytes = this._bytes(id);
    this._measure(id, startedAt);
    this._state.patch(id, { state: 'active', ms, bytes });
    if ([...entry.reportWhen].some(current => current())) clearProblem(`${entry.def.failureCode ?? FEATURE_LOAD_FAILED}:${id}`);
    console.info(`[feature] ${id} ← ${trigger} · ${ms} ms${bytes != null ? ` · ${Math.round(bytes / 1024)} KB` : ''}`);
  }

  private _measure(id: string, startedAt: number): void {
    try {
      performance.measure(`rv:feature.${id}`, { start: startedAt, end: now() });
    } catch { /* measure is diagnostics only */ }
  }

  private _bytes(id: string): number | null {
    try { return this._hooks.bytesOf?.(id) ?? null; } catch { return null; }
  }

  private _showHint(label: string): void {
    this._hintCount++;
    if (this._hintCount === 1) this._hintShownAt = now();
    try { this._hooks.showHint?.(`Loading ${label} …`); } catch { /* UI only */ }
  }

  private _hideHint(): void {
    if (this._hintCount === 0) return;
    this._hintCount--;
    if (this._hintCount > 0) return;
    const left = FEATURE_HINT_MIN_MS - (now() - this._hintShownAt);
    const hide = (): void => {
      if (this._hintCount > 0) return;
      try { this._hooks.hideHint?.(); } catch { /* UI only */ }
    };
    if (left > 0) setTimeout(hide, left); else hide();
  }
}

/** Compile-time guard for the state union (keeps the import used in emitted d.ts). */
export const FEATURE_STATES: readonly FeatureState[] = ['declared', 'loading', 'active', 'failed'];

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function round(ms: number): number {
  return Math.round(ms * 10) / 10;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Activates `id` when this build declares it and it is not active yet; resolves at once
 * otherwise (plan-652 section 2.4.5). For callers that need a feature's plugin next -
 * importers, MCP tools - without knowing whether the build ships the feature (community
 * edition, restricted customer profile) or whether it is lazy at all. A failed activation
 * rejects (the loader already reported it).
 */
export function ensureFeatureIfDeclared(
  viewer: { features?: Pick<FeatureLoader, 'isDeclared' | 'isActive' | 'ensure'> } | null | undefined,
  id: string,
  trigger: FeatureTrigger,
  isCurrent?: () => boolean,
): Promise<void> {
  const loader = viewer?.features;
  if (!loader || typeof loader.isDeclared !== 'function') return Promise.resolve();
  if (!loader.isDeclared(id) || loader.isActive(id)) return Promise.resolve();
  return isCurrent ? loader.ensure(id, trigger, isCurrent) : loader.ensure(id, trigger);
}

// ── Build table (dist/feature-chunks.json) ─────────────────────────────

/** One row of `feature-chunks.json`, written by `scripts/gen-feature-chunks.mjs`. */
export interface FeatureChunkRow {
  files: string[];
  bytes: number;
}

let _chunkTable: Record<string, FeatureChunkRow> | null = null;
let _chunkTablePromise: Promise<Record<string, FeatureChunkRow> | null> | null = null;

//! Fetches `feature-chunks.json` next to the page once; resolves null when the build has none (dev server).
export function loadFeatureChunks(url = 'feature-chunks.json'): Promise<Record<string, FeatureChunkRow> | null> {
  if (!_chunkTablePromise) {
    _chunkTablePromise = (typeof fetch === 'function' ? fetch(url, { cache: 'no-cache' }) : Promise.reject(new Error('no fetch')))
      .then((r) => (r.ok ? r.json() as Promise<Record<string, FeatureChunkRow>> : null))
      .then((table) => { _chunkTable = table && typeof table === 'object' ? table : null; return _chunkTable; })
      .catch(() => null);
  }
  return _chunkTablePromise;
}

//! Synchronous byte lookup from the loaded table; null before it loaded or for unknown ids.
export function featureChunkBytes(id: string): number | null {
  const row = _chunkTable?.[id];
  return row && typeof row.bytes === 'number' ? row.bytes : null;
}

//! The chunk files of one feature (for prefetch), empty when unknown.
export function featureChunkFiles(id: string): readonly string[] {
  return _chunkTable?.[id]?.files ?? [];
}

/** Test seam: set (or with null clear) the chunk table. */
export function setFeatureChunksForTests(table: Record<string, FeatureChunkRow> | null): void {
  _chunkTable = table;
  _chunkTablePromise = table ? Promise.resolve(table) : null;
}

// ── Retry command (Problems panel action) ──────────────────────────────

//! Registers the `feature.retry` / `feature.reload` commands the `feature-load-failed` problem offers. Idempotent per registry.
export function registerFeatureRetryCommand(
  registry: { register(desc: unknown): () => void; get(id: string): unknown },
): void {
  if (!registry.get(FEATURE_RETRY_COMMAND)) registerRetry(registry);
  if (!registry.get(FEATURE_RELOAD_COMMAND)) registerReload(registry);
}

function registerRetry(registry: { register(desc: unknown): () => void }): void {
  const impl = {
    enabled: (ctx: { viewer: RVViewer }, args: { id?: string }) =>
      (args?.id && ctx.viewer.features?.isDeclared(args.id)) ? true as const : { reason: `Unknown feature "${String(args?.id)}"` },
    run: async (ctx: { viewer: RVViewer }, args: { id: string }) => {
      const loader = ctx.viewer.features;
      const last = loader.statuses().find((s) => s.id === args.id)?.trigger;
      await loader.ensure(args.id, last && last !== 'startup' ? last : 'command:feature.retry');
      return { id: args.id, state: loader.statuses().find((s) => s.id === args.id)?.state ?? 'declared' };
    },
  };
  registry.register({
    id: FEATURE_RETRY_COMMAND,
    label: 'Retry loading feature',
    readOnly: true,
    scope: 'none',
    available: true,
    unavailableReason: '',
    argsSchema: { id: 'string' },
    impl: () => Promise.resolve(impl),
    eagerImpl: impl,
  });
}

function registerReload(registry: { register(desc: unknown): () => void }): void {
  // Reload is the fallback when a chunk cannot be re-imported in this page. The draft
  // autosave carries the document across it; the beforeunload guard (main.ts) still asks
  // when work is not persisted yet.
  const reload = {
    enabled: () => true as const,
    run: async () => {
      if (typeof location !== 'undefined') location.reload();
      return { reloaded: true };
    },
  };
  registry.register({
    id: FEATURE_RELOAD_COMMAND,
    label: 'Reload page',
    readOnly: true,
    scope: 'none',
    available: true,
    unavailableReason: '',
    argsSchema: {},
    impl: () => Promise.resolve(reload),
    eagerImpl: reload,
  });
}

// ── Stale-deploy chunk errors (vite:preloadError) ──────────────────────

/** Problem id of a chunk that a newer deploy removed. */
export const FEATURE_STALE_BUILD_PROBLEM = 'feature-stale-build';

let _preloadHandlerInstalled = false;

//! Handles `vite:preloadError` centrally: no uncaught rejection, no auto-reload, one Problems entry.
//! Reloading is left to the user on purpose — an unsaved editor document must never be thrown away.
export function installPreloadErrorHandler(target: Pick<Window, 'addEventListener'> | undefined = typeof window !== 'undefined' ? window : undefined): void {
  if (_preloadHandlerInstalled || !target) return;
  _preloadHandlerInstalled = true;
  target.addEventListener('vite:preloadError', ((event: Event & { payload?: unknown }) => {
    // The import()'s own rejection still reaches its caller (FeatureLoader.ensure → failed +
    // retry); preventDefault only stops Vite from re-throwing it as an unhandled error.
    event.preventDefault();
    const payload = event.payload;
    const detail = payload instanceof Error ? payload.message : String(payload ?? 'chunk could not be loaded');
    console.warn('[feature] a code chunk could not be loaded — probably a newer version was deployed:', payload);
    reportProblem({
      id: FEATURE_STALE_BUILD_PROBLEM,
      severity: 'warning',
      code: FEATURE_STALE_BUILD_PROBLEM,
      title: 'New version available — reload',
      detail: `A part of the application could not be loaded (${detail}). A newer version was probably deployed. `
        + 'Save your work, then reload the page.',
    });
  }) as EventListener);
}
