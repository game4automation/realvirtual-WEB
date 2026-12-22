// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * InterfaceManager — Coordinates industrial interface plugins.
 *
 * Enforces the mutex constraint: only one interface may be active at a time.
 * Provides a registry of available interface implementations and handles
 * activation/deactivation with proper state transitions.
 *
 * Usage:
 *   const manager = new InterfaceManager();
 *   manager.register(new WebSocketRealtimeInterface());
 *   manager.register(new MQTTInterface());
 *   viewer.use(manager);
 *   await manager.activate('websocket-realtime', settings);
 */

import { bootSkips } from '../core/engine/rv-follower-flag';
import { isUsageLocked, whenUsageGranted, needsTermsForAction, requireTermsForAction, TERMS_REFUSAL } from '../core/hmi/usage-gate';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { RVViewer } from '../core/rv-viewer';
import type { PluginContext } from '../core/rv-plugin-context';
import type { LoadResult } from '../core/engine/rv-scene-loader';
import type { BaseIndustrialInterface } from './base-industrial-interface';
import type { InterfaceSettings, InterfaceType } from './interface-settings-store';
import { loadInterfaceSettings } from './interface-settings-store';

export interface InterfaceDeclaration {
  readonly interfaceId: string;
  readonly featureId: string;
  readonly protocolName: string;
}

export class InterfaceManager implements RVViewerPlugin {
  readonly id = 'interface-manager';
  readonly core = true;
  readonly order = 5; // Run before interface plugins

  private viewer: RVViewer | null = null;
  private context?: PluginContext;
  private attachGeneration = 0;
  private usageGeneration = 0;
  private registry = new Map<string, BaseIndustrialInterface>();
  private declarations = new Map<string, InterfaceDeclaration>();
  private factories = new Map<string, () => BaseIndustrialInterface>();
  private _activeId: string | null = null;
  private _activating = false; // Fix 2: mutex guard against concurrent activate

  init(viewer: RVViewer, context?: PluginContext): void {
    this.viewer = viewer;
    this.context = context;
  }

  /** Register an interface implementation. Does NOT activate it. */
  register(iface: BaseIndustrialInterface): this {
    this.registry.set(iface.id, iface);
    return this;
  }

  /** Declare an available protocol without loading its implementation. */
  declareInterface(declaration: InterfaceDeclaration): this {
    this.declarations.set(declaration.interfaceId, declaration);
    return this;
  }

  /** Register an on-demand factory without constructing or activating an interface. */
  registerFactory(interfaceId: string, factory: () => BaseIndustrialInterface): this {
    if (!this.factories.has(interfaceId)) this.factories.set(interfaceId, factory);
    return this;
  }

  /** List available protocols without loading adapters; registered instances take precedence. */
  getAvailable(): readonly { interfaceId: string; protocolName: string }[] {
    const protocols = new Map<string, { interfaceId: string; protocolName: string }>();
    for (const declaration of this.declarations.values()) {
      protocols.set(declaration.interfaceId, {
        interfaceId: declaration.interfaceId, protocolName: declaration.protocolName,
      });
    }
    for (const iface of this.registry.values()) {
      protocols.set(iface.id, { interfaceId: iface.id, protocolName: iface.protocolName });
    }
    return [...protocols.values()];
  }

  /** Get all registered interface implementations. */
  getRegistered(): ReadonlyMap<string, BaseIndustrialInterface> {
    return this.registry;
  }

  /** Get the currently active interface (or null). */
  getActive(): BaseIndustrialInterface | null {
    return this._activeId ? (this.registry.get(this._activeId) ?? null) : null;
  }

  /** Get the active interface ID. */
  get activeId(): string | null {
    return this._activeId;
  }

  /**
   * The endpoint of the active interface's CURRENT connection, normalised to
   * the HTTP origin it shares with a REST gateway (plan-498 "Transport-
   * Erkennung"): `ws:` → `http:`, `wss:` → `https:`, default ports explicit-
   * free (`ws://h:80` ≡ `http://h`), path/query dropped. `null` when no
   * interface is active or it is not connected.
   */
  getActiveEndpoint(): URL | null {
    const endpoint = this.getActive()?.connectedEndpoint ?? null;
    return endpoint ? normalizeEndpointOrigin(endpoint) : null;
  }

  /**
   * Activate an interface by its ID.
   * Disconnects any previously active interface first (mutex).
   */
  async activate(interfaceId: string, settings: InterfaceSettings, opts?: { background?: boolean }): Promise<void> {
    if (bootSkips('interfaces')) return;
    if (!opts?.background && needsTermsForAction() && !await requireTermsForAction('Connect industrial interface')) throw new Error(TERMS_REFUSAL);
    // Fix 2: Guard against concurrent activate calls
    if (this._activating) return;
    this._activating = true;
    const generation = ++this.attachGeneration;

    try {
      let iface = this.registry.get(interfaceId);
      const declaredAdapter = !iface;
      if (!iface) {
        const declaration = this.declarations.get(interfaceId);
        if (!declaration || !this.context) throw new Error(`Interface '${interfaceId}' not registered`);
        const granted = await this.context.requestLiveAttach('interfaceActive');
        if (generation !== this.attachGeneration) {
          // A late reservation must not outlive the cancelled activation.
          // An existing active connection still owns its reservation.
          if (!this._activeId) this.context.setLiveAttachState('interfaceActive', false);
          return;
        }
        if (!granted) return;
        await this.context.ensureFeature(declaration.featureId);
        if (generation !== this.attachGeneration) {
          // A model change, disposal or deactivation during feature loading must never construct or connect.
          if (!this._activeId) this.context.setLiveAttachState('interfaceActive', false);
          return;
        }
        // An explicitly registered instance wins even if it arrived during loading.
        iface = this.registry.get(interfaceId);
        if (!iface) {
          const factory = this.factories.get(interfaceId);
          if (!factory) throw new Error(`Interface '${interfaceId}' not registered`);
          iface = factory();
          this.registry.set(interfaceId, iface);
        }
        // A model change or deactivation during feature loading must never connect.
        // Also guard against a synchronous factory that invalidates this activation.
        if (generation !== this.attachGeneration) return;
      }
      if (!iface) throw new Error(`Interface '${interfaceId}' not registered`);
      // Reserve before consent/connect awaits so cold script starts see it.
      if (!declaredAdapter && this.context && !await this.context.requestLiveAttach('interfaceActive')) return;
      if (generation !== this.attachGeneration) return;
      // Deactivate current (same or different ID) to reset state
      if (this._activeId) {
        this.getActive()?.disconnect();
      }

      this._activeId = interfaceId;

      // Pass viewer reference and connect
      if (this.viewer) {
        iface.onModelLoaded?.(
          { drives: [], sensors: [], sources: [], extras: {} } as unknown as LoadResult,
          this.viewer,
        );
      }

      await iface.connect(settings);
      if (generation !== this.attachGeneration) this.deactivate();
    } catch (error) {
      this.deactivate();
      throw error;
    } finally {
      this._activating = false;
    }
  }

  /** Deactivate the current interface (disconnect + cleanup). */
  deactivate(): void {
    this.attachGeneration++;
    this.context?.setLiveAttachState('interfaceActive', false);
    if (!this._activeId) return;

    const iface = this.registry.get(this._activeId);
    if (iface) {
      iface.disconnect();
    }

    this._activeId = null;
  }

  // ── RVViewerPlugin Lifecycle ──

  onModelLoaded(result: LoadResult, viewer: RVViewer, loadTrusted: boolean = this.context?.isModelLoadInProgress(result) !== false
    ? viewer.loadTrust.trusted : viewer.modelProvenance.trusted): void {
    if (bootSkips('interfaces')) return;
    this.viewer = viewer;
    const generation = ++this.usageGeneration;
    if (isUsageLocked()) {
      // Keep this load's verdict if the usage gate opens during the load;
      // afterwards only the persistent provenance describes the model on screen.
      void whenUsageGranted().then(() => {
        if (generation === this.usageGeneration && this.viewer === viewer) {
          this.onModelLoaded(result, viewer, this.context?.isModelLoadInProgress(result) !== false
            ? loadTrusted : viewer.modelProvenance.trusted);
        }
      });
      return;
    }

    // F17 covers existing interfaces and auto-connect. Thomas, 2026-12-14:
    // a share decrypted with its fragment key and password has session trust.
    // A plain link alone cannot authorize either path.
    if (!loadTrusted) return;

    // Forward to active interface
    const active = this.getActive();
    if (active) {
      active.onModelLoaded?.(result, viewer);
    } else {
      // Fix 8: Use activate() which properly sets _settings and calls connect()
      const settings = loadInterfaceSettings();
      if (settings.activeType !== 'none' && settings.autoConnect) {
        if (this.registry.has(settings.activeType) || this.declarations.has(settings.activeType)) {
          this.activate(settings.activeType, settings, { background: true }).catch((err) => {
            console.warn(`[interface-manager] Auto-connect failed:`, err);
          });
        }
      }
    }
  }

  onModelCleared(): void {
    this.usageGeneration++;
    if (this._activating) {
      this.attachGeneration++;
      if (!this._activeId) this.context?.setLiveAttachState('interfaceActive', false);
    }
    // Interface connections are independent of model — don't disconnect
  }

  onConnectionStateChanged(state: 'Connected' | 'Disconnected', viewer: RVViewer): void {
    const active = this.getActive();
    if (active && 'onConnectionStateChanged' in active) {
      (active as RVViewerPlugin).onConnectionStateChanged?.(state, viewer);
    }
  }

  onFixedUpdatePre(dt: number): void {
    const active = this.getActive();
    active?.onFixedUpdatePre?.(dt);
  }

  onFixedUpdatePost(dt: number): void {
    const active = this.getActive();
    active?.onFixedUpdatePost?.(dt);
  }

  dispose(): void {
    this.usageGeneration++;
    this.deactivate();
    // Fix 9: Dispose all registered interfaces, not just the active one
    for (const iface of this.registry.values()) {
      iface.dispose?.();
    }
    this.registry.clear();
    this.viewer = null;
  }
}

/**
 * `ws`/`wss` → `http`/`https`, default port dropped, path/query/hash cleared —
 * so two spellings of one server compare equal via `.origin` / `.href`.
 */
export function normalizeEndpointOrigin(endpoint: URL): URL {
  const url = new URL(endpoint.href);
  if (url.protocol === 'ws:') url.protocol = 'http:';
  else if (url.protocol === 'wss:') url.protocol = 'https:';
  // The URL parser already drops a port equal to the scheme default; after a
  // protocol change it must be re-checked against the NEW scheme.
  if ((url.protocol === 'http:' && url.port === '80') || (url.protocol === 'https:' && url.port === '443')) url.port = '';
  url.pathname = '/';
  url.search = '';
  url.hash = '';
  url.username = '';
  url.password = '';
  return url;
}
