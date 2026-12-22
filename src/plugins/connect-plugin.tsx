// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * connect-plugin.tsx — realvirtual CONNECT gateway plugin.
 *
 * Registers an icon button in the TopBar ('toolbar-button' slot) that
 * toggles the ConnectPanel via the LeftPanelManager. A green dot on the
 * Cable icon indicates an active gateway connection.
 */

import { bootSkips } from '../core/engine/rv-follower-flag';
import { isUsageLocked, whenUsageGranted } from '../core/hmi/usage-gate';
import { signalOwnersFromProviders } from '../core/engine/rv-signal-owners';
import { lazy, Suspense, useSyncExternalStore, useCallback } from 'react';
import { Cable } from '@mui/icons-material';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { RVViewer } from '../core/rv-viewer';
import type { PluginContext } from '../core/rv-plugin-context';
import type { LoadResult } from '../core/engine/rv-scene-loader';
import type { UISlotEntry, UISlotProps } from '../core/rv-ui-plugin';
import { modeContext } from '../core/rv-mode-manager';
import { ACTIVITY_BAR_WIDTH, getStoredConnectPanelWidth } from '../core/hmi/layout-constants';
import { registerDockedWindow, toggleWindow } from '../core/hmi/register-window';
import { closeConnectWindows, registerConnectSubWindows } from '../core/hmi/connect-window-openers';
import { isUseCaseEntry } from '../core/rv-entry-intent';
import { preloadConnectPanel } from '../core/hmi/ConnectPanelHost';
import { WebSocketRealtimeInterface } from '../interfaces/websocket-realtime-interface';
import { getConnectPerformance } from '../core/hmi/connect-performance';
import { blockConnectDocumentValues, connectModelValuesAllowed, connectModelValuesReadable, getConnectLease,
  LEASE_STOP_FAILED, subscribeConnectLease, transitionConnectDocument, usesDocumentLease } from '../core/hmi/connect-document-lease';
import { INTERFACE_DEFAULTS, type InterfaceSettings } from '../interfaces/interface-settings-store';
import { getAppConfig } from '../core/rv-app-config';
import {
  withOpContext,
  clearConnectWriteDrops, clearConnectWriteRefusals, connectModelInputs, connectWriteRefusals,
  subscribeConnectStore,
  getConnectSnapshot,
  hasLoadedConnectInterfaces,
  hasStoredServerUrl,
  hasAutoConnectOptOut,
  hasUserConnectedBefore,
  isLocalGatewayTarget,
  isLoopbackOrigin,
  connectMetadataContext, hasCurrentConnectInterfaces,
  installConnectActiveDocumentNotifier,
  uninstallConnectActiveDocumentNotifier,
  isModelManagedInterfaceType,
  reconcileInterfaces,
  clearReconcileReports,
} from '../core/hmi/connect-state';
import { ConnectPlcProjection } from '../core/hmi/connect-plc-index';
import type { ConnectInterface, ConnectSnapshot } from '../core/hmi/connect-types';
import { collectModelPlcSignals } from '../core/import/rv-model-plc-signals';
import { creatablePlcOnly } from '../core/import/rv-signal-reconcile';
import {
  clearSignalReconcileProblems,
  reportSignalReconcileProblems,
} from '../core/hmi/problems-store';
import { createTrailingEdgeDebounce } from './diagnose/debounce';
import { isConnectDataStale } from '../core/hmi/connect-staleness';
import { CONNECT_OPEN_PANEL_COMMAND, ensureConnectCommandsRegistered } from '../core/hmi/connect-commands';
import { commandRegistry } from '../core/hmi/rv-command-registry';
import { deriveConnectRegistrationState, getLicenseSnapshot, subscribeLicenseStore } from '../core/hmi/license-store';
import {
  ConnectWriteGateNotice,
  CONNECT_WRITE_GATE_NOTICE_ID,
} from '../core/hmi/ConnectWriteGateNotice';
import {
  ConnectNoDataNotice,
  CONNECT_NO_DATA_NOTICE_ID,
} from '../core/hmi/ConnectNoDataNotice';
import { connectTabMayWrite, countModelPlcInputs } from '../core/hmi/connect-write-refused-inputs';
import type { SignalStore } from '../core/engine/rv-signal-store';
import { refreshConnectAgentApproval } from '../core/hmi/ai-consent-store';
import { connectNoDataWatch } from '../core/hmi/connect-no-data-watch';
import { ISA_AMBER } from '../core/hmi/isa-colors';
import { FS } from '../core/hmi/shared-sx';
import { connectStreamBlock } from '../core/hmi/connect-stream';
import { getConnectWriteSeat, subscribeConnectWriteSeat } from '../core/hmi/connect-write-seat';
import { signalProviderKey, type SignalSourceRef } from '../core/engine/rv-signal-provider';
import { Tooltip, IconButton, Box } from '@mui/material';

export const CONNECT_WRITE_REFUSED_BANNER_ID = 'connect-write-refused-banner';
const LazyWriteRefusedSlot = lazy(() => import('../core/hmi/ConnectWriteRefusedBannerSlot')
  .then(module => ({ default: module.ConnectWriteRefusedBannerSlot })));

/** Load the full visibility rule only after this tab was refused a write: no refusal, no notice. */
export function ConnectWriteRefusedBannerGate(props: UISlotProps) {
  const refusal = useSyncExternalStore(connectWriteRefusals.subscribe, connectWriteRefusals.getSnapshot);
  if (refusal.count === 0) return null;
  return <Suspense fallback={null}><LazyWriteRefusedSlot {...props} /></Suspense>;
}

// ── CONNECT signal metadata → SignalStore ─────────────────────────────

// ── Activity Bar Button Component (opens the CONNECT left window) ─────

export function ConnectToolbarButton({ viewer }: UISlotProps) {
  const connectSnap = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const license = useSyncExternalStore(subscribeLicenseStore, getLicenseSnapshot);
  const unregistered = deriveConnectRegistrationState(license.status).showCard;
  const lpm = viewer.leftPanelManager;
  const panelSnap = useSyncExternalStore(lpm.subscribe, lpm.getSnapshot);
  const isActive = panelSnap.activePanel === 'connect';
  const isConnected = connectSnap.state === 'connected';
  // Stale (gateway unreachable / errored) wins over connected: the amber dot on
  // this icon is the ONLY global indicator for lost live data (no banner/chip).
  const isStale = isConnectDataStale(connectSnap, hasStoredServerUrl());

  const handleClick = useCallback(() => {
    if (unregistered) {
      ensureConnectCommandsRegistered();
      void commandRegistry.execute(CONNECT_OPEN_PANEL_COMMAND, { section: 'register' }, { origin: 'ui', viewer });
      return;
    }
    // The CONNECT window's toggle: `ui.panel.toggle` (plan-2578 P4, W2). Its
    // opener uses the user's persisted resize (falls back to the default) so the
    // viewport shift matches the width the panel will actually render with.
    void toggleWindow('connect', undefined, viewer);
  }, [unregistered, viewer]);

  const title = unregistered ? 'CONNECT is not registered - register free' : isStale
    ? 'CONNECT - live data lost'
    : isConnected ? 'CONNECT (connected)' : 'realvirtual CONNECT';

  return (
    <Tooltip title={title} placement="right">
      <IconButton
        size="small"
        color={isActive ? 'primary' : 'inherit'}
        sx={{ p: 0.75, position: 'relative', ...(unregistered ? { width: ACTIVITY_BAR_WIDTH, px: 0, flexDirection: 'column', gap: 0.25, borderRadius: 1 } : {}) }}
        onClick={handleClick}
        onPointerEnter={() => { void preloadConnectPanel(); }}
        onFocus={() => { void preloadConnectPanel(); }}
        aria-label={title}
        aria-pressed={isActive}
      >
        <Cable fontSize="small" />
        {unregistered && <Box component="span" sx={{ fontSize: FS.label, lineHeight: 1.2, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Register</Box>}
        {/* Status dot: amber = live data lost, green = connected */}
        {(unregistered || isStale || isConnected) && (
          <Box
            data-testid="connect-status-dot"
            sx={{
              position: 'absolute', top: 4, right: 4, width: 6, height: 6,
              borderRadius: '50%', bgcolor: unregistered || isStale ? ISA_AMBER : '#66bb6a',
            }}
          />
        )}
      </IconButton>
    </Tooltip>
  );
}

// ── Auto WS stream ────────────────────────────────────────────────────

/** Build WebSocket-Realtime settings targeting a CONNECT gateway's /ws from its REST URL. */
export function buildConnectWsSettings(serverUrl: string): InterfaceSettings {
  let host = 'localhost';
  let port = 5100;
  let ssl = false;
  let pathPrefix = '';
  try {
    const u = new URL(serverUrl);
    host = u.hostname || host;
    ssl = u.protocol === 'https:';
    port = u.port ? parseInt(u.port, 10) : (ssl ? 443 : 80);
    // A gateway behind a reverse-proxy path (`https://host/connect`) keeps that path for /ws.
    pathPrefix = u.pathname.replace(/\/+$/, '');
  } catch {
    // keep defaults
  }
  return {
    ...INTERFACE_DEFAULTS,
    activeType: 'websocket-realtime',
    autoConnect: true,
    wsAddress: host,
    wsPort: port,
    wsUseSSL: ssl,
    wsPath: `${pathPrefix}/ws`,
  };
}

// ── Boot auto-reconnect (plan-421 F1) ────────────────────────────────

/**
 * Backoff ladder of the page-load auto-probe, in milliseconds. The LAST entry
 * repeats forever: after the fast opening chain the plugin keeps probing at
 * most once per 60 s, so a CONNECT that is started minutes AFTER the page still
 * gets picked up without any user action. A finite chain would have missed
 * exactly the case the user reported (plan-421 F1 / SOL-R1-4).
 */
const BOOT_RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000] as const;

/**
 * Minimum spacing between two wake-triggered probes (visibility/online). Those
 * events are user/OS driven and may arrive in bursts (alt-tabbing); the spacing
 * keeps a burst from turning into a burst of gateway requests.
 */
const WAKE_MIN_SPACING_MS = 1_000;

// ── The ONE /status poll (plan-562 F5) ───────────────────────────────

/** Poll cadence of `GET /status` — the rate the panel used before plan-562. */
export const CONNECT_STATUS_POLL_MS = 2_000;

/**
 * Deadline for one `/status` request. A gateway that needs longer than this is
 * not answering, and holding the request open would starve the write-gate and
 * no-data notices of fresh counters for as long as the socket hangs.
 */
export const CONNECT_STATUS_TIMEOUT_MS = 5_000;

/**
 * The single owner of the `/status` poll.
 *
 * Before plan-562 the ConnectPanel owned it and gated it on "panel open", which
 * was right while the status only drove dots inside that panel. It no longer is:
 * the write-gate overlay and the no-data notice are the whole point of the poll
 * and they live OVER the 3D view, where the panel is closed. So the poll moved
 * here — one owner, running whenever the gateway is connected, panel or no panel —
 * and the panel became a reader of the same store.
 *
 * Exported so the poll can be driven in a test without booting the plugin's
 * auto-reconnect machinery.
 */
export class ConnectStatusPoll {
  private timer: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;
  /** Gateway the running timer belongs to; '' while stopped. */
  private polledUrl = '';
  private disposed = false;

  /** Observe the store and poll for as long as it reports a connected gateway. */
  start(): void {
    if (bootSkips('connect-gateway')) return;
    if (this.unsubscribe || this.disposed) return;
    this.unsubscribe = subscribeConnectStore(() => this.sync());
    this.sync();
  }

  /** Start, stop or re-target the timer to match the current store state. */
  private sync(): void {
    if (this.disposed) return;
    const snap = getConnectSnapshot();
    const wanted = snap.state === 'connected' ? snap.serverUrl : '';
    if (wanted === this.polledUrl) return;
    this.stopTimer();
    this.polledUrl = wanted;
    if (!wanted) return;
    // First tick immediately: the notices must not wait 2 s for the first
    // counters, and the connect itself is the moment they matter most.
    this.tick();
    this.timer = setInterval(() => this.tick(), CONNECT_STATUS_POLL_MS);
  }

  /**
   * One request per tick, with its own deadline. Ticks are deliberately NOT
   * serialised on the previous one: a hanging request must not swallow the next
   * tick, and connect-store discards any answer whose gateway generation moved on.
   */
  private tick(): void {
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), CONNECT_STATUS_TIMEOUT_MS);
    const serverUrl = getConnectSnapshot().serverUrl;
    void import('./connect-ops-viewer').then(ops => {
      if (!controller.signal.aborted && serverUrl === getConnectSnapshot().serverUrl) {
        return ops.fetchStatus({ signal: controller.signal });
      }
    }).catch(error => console.warn('[connect] status:', error)).finally(() => clearTimeout(deadline));
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopTimer();
    this.polledUrl = '';
    this.unsubscribe?.();
    this.unsubscribe = null;
  }
}

// ── Reconcile trigger (plan-589 F6, §2.6) ────────────────────────────

/**
 * Quiet window before a reconcile run.
 *
 * Every trigger is a burst by nature: a model load registers thousands of signals, a placement
 * adds a subtree, a CONNECT PUT is followed by the next `/status` poll. 250 ms (plan-589 §5.2) is
 * the "has come to rest" distance — long enough that one user action produces ONE run, short
 * enough that the badge feels immediate.
 */
export const RECONCILE_DEBOUNCE_MS = 250;

// ── Plugin Class ─────────────────────────────────────────────────────

/** True while a configured CONNECT interface is enabled and connected (the gateway reachable). */
const NO_STALE_SIGNALS: ReadonlySet<string> = new Set();

/** Names the gateway carries from a source that is not live (switched off, stopped, disconnected). */
export function connectStaleSignalNames(
  snap: ConnectSnapshot, interfaces: ReadonlyArray<ConnectSnapshot['interfaces'][number]>,
): ReadonlySet<string> {
  let stale: Set<string> | null = null;
  for (const iface of interfaces) {
    if (connectInterfaceLive(snap, iface)) continue;
    stale ??= new Set<string>();
    for (const sig of iface.signals ?? []) stale.add(sig.name);
    for (const topic of iface.topics ?? []) for (const sig of topic.signals ?? []) stale.add(sig.name);
  }
  return stale ?? NO_STALE_SIGNALS;
}

function connectInterfaceLive(snap: ConnectSnapshot, iface: ConnectSnapshot['interfaces'][number]): boolean {
  const status = snap.interfaceStatus[iface.id]?.status;
  return snap.state === 'connected' && !snap.gatewayUnreachable
    && iface.enabled !== false && (status === undefined || status === 'Connected');
}

/** Snapshot labels supplied by CONNECT, with the interface id as fallback. */
export function connectOwnerLabels(snap: ConnectSnapshot): (interfaceId: string) => string {
  const labels = new Map(snap.interfaces.map(iface =>
    [iface.id, typeof iface.name === 'string' ? iface.name : iface.id]));
  return interfaceId => labels.get(interfaceId) ?? interfaceId;
}

export class ConnectPlugin implements RVViewerPlugin {
  readonly id = 'connect';
  readonly order = 55;

  readonly slots: UISlotEntry[] = [
    { slot: 'overlay', component: ConnectWriteRefusedBannerGate, order: 89, visibilityId: CONNECT_WRITE_REFUSED_BANNER_ID },
    // Opens a left-docked window → lives in the activity bar.
    //
    // The ActivityBar shows entries WITHOUT a rule unconditionally (unlike the
    // ButtonPanel, which hides ruleless entries outside hmi), so the Viewer
    // needs an explicit rule here (plan-387 F4). It is a plain `hiddenIn` rather
    // than a `modes` declaration on the plugin: the CONNECT gateway connection
    // must keep running in the Viewer, only its window-opener disappears.
    {
      slot: 'activity-bar', component: ConnectToolbarButton, order: 60,
      visibilityRule: { hiddenIn: [modeContext('viewer')] },
    },
    // The write-gate notice stays over the scene; no-data warnings use the
    // existing messages surface, one tile per interface.
    // They carry a visibility id (and no rule) so a deploy can switch them off
    // without a code change, and they render nothing at all until the gateway
    // actually reports a blocked write / a silent worker.
    {
      slot: 'overlay', component: ConnectWriteGateNotice, order: 90,
      visibilityId: CONNECT_WRITE_GATE_NOTICE_ID,
    },
    {
      slot: 'messages', component: ConnectNoDataNotice, order: 8,
      visibilityId: CONNECT_NO_DATA_NOTICE_ID,
    },
  ];

  /**
   * Embedded WebSocket-Realtime client that streams live signal values from the connected
   * CONNECT gateway (ws://…/ws) into the viewer SignalStore. Owned here — not registered with the
   * InterfaceManager — so it never consumes the single-interface mutex of the Interfaces tab.
   */
  private wsStream: WebSocketRealtimeInterface | null = null;
  private viewer: RVViewer | null = null;
  private unsubscribe: (() => void) | null = null;
  private unsubscribeLease: (() => void) | null = null;
  private tabMayWrite = false;
  private observedSignalStore: SignalStore | null = null;
  private writeRefusalOn = false;
  private writeRefusalWiring: typeof import('../core/hmi/connect-write-refusal-wiring') | null = null;

  /** Read-only tab on a gateway that knows write seats: only then is a refusal worth reporting. */
  private writeRefusalWanted(): boolean {
    return this.writeRefusalOn && getConnectWriteSeat().supported && !this.tabMayWrite;
  }

  /**
   * The observer and the refused-command event live in a module that is loaded only once this tab is
   * read-only. The state is re-read when the module arrives, so a tab that turned writable meanwhile
   * ends up with no observer.
   */
  private syncWriteAttemptObserver(store: SignalStore | null = this.viewer?.signalStore ?? this.observedSignalStore): void {
    this.observedSignalStore = store;
    const wiring = this.writeRefusalWiring;
    if (wiring) { wiring.applyWriteRefusalWiring(store, this.writeRefusalWanted()); return; }
    if (!this.writeRefusalWanted()) return;
    void import('../core/hmi/connect-write-refusal-wiring').then(loaded => {
      this.writeRefusalWiring = loaded;
      loaded.applyWriteRefusalWiring(this.observedSignalStore, this.writeRefusalWanted());
    }).catch(() => { /* chunk unavailable: the tab stays without refusal reporting */ });
  }
  private unsubscribeSeat: (() => void) | null = null;
  private streamPolicyOff = () => {};
  private streaming = false;
  private context?: PluginContext;
  private streamGeneration = 0;
  private streamConsentDenied = false;
  private projection = new ConnectPlcProjection();
  private readonly registeredProviders = new Map<string, Set<string>>();
  private readonly registeredProviderSources = new Map<string, Pick<SignalSourceRef, 'interfaceId' | 'topic'>>();

  // ── Boot auto-reconnect state (plan-421 F1) ──
  /** Loop is running: a timer is pending or an attempt is in flight. */
  private retryArmed = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Index into {@link BOOT_RETRY_DELAYS_MS}; saturates on the last (60 s) entry. */
  private retryStep = 0;
  /**
   * Cancellation token. Every cancel point — dispose, re-init, a manual Connect,
   * a URL change — bumps it, so an attempt whose async steps resolve afterwards
   * writes no state and schedules nothing.
   */
  private retryGeneration = 0;
  /** At most ONE probe in flight; a firing timer never stacks a second one. */
  private retryInFlight = false;
  /** `Date.now()` of the last started probe — wake-trigger spacing only. */
  private lastAttemptAt = Number.NEGATIVE_INFINITY;
  private disposed = false;
  /** plan-562: the one `/status` poll, owned here and nowhere else. */
  private statusPoll: ConnectStatusPoll | null = null;
  private lastSeenServerUrl = '';
  private lastSeenState: ConnectSnapshot['state'] = 'disconnected';

  // ── Reconcile (plan-589 F6) ──
  /**
   * Interface ids whose report the pending run must recompute; empty together with
   * {@link reconcileEverything} `false` means nothing is pending. Only the AFFECTED interfaces are
   * recomputed (§2.6): a signal added to one interface must not re-walk the other four.
   */
  private readonly pendingReconcile = new Set<string>();
  /** The pending run covers every interface (model load, placement, catalog change). */
  private reconcileEverything = false;
  /** The `interfaces` array the last reconcile ran against — per-id identity tells us what moved. */
  private lastReconciledInterfaces: ConnectInterface[] | null = null;
  private readonly reconcileDebounce = createTrailingEdgeDebounce<void>(
    RECONCILE_DEBOUNCE_MS, () => this.runReconcile(),
  );
  /** Unsubscribers of the model-side triggers (placement event, signal catalog). */
  private reconcileUnsubs: (() => void)[] = [];
  private clearUpdateHints?: () => void;

  /**
   * The target the live value stream ACTUALLY reached (plan-498 transport
   * detection) — `null` unless the stream is connected. The FMU provisioning
   * plugin compares its origin with the gateway URL: this stream, not the
   * InterfaceManager, is what the CONNECT panel connects.
   */
  get streamEndpoint(): URL | null {
    return connectModelValuesReadable() ? this.wsStream?.connectedEndpoint ?? null : null;
  }

  /** Connection state of the live value stream (`disconnected` without a model). */
  get streamConnectionState(): string {
    return connectModelValuesReadable() ? this.wsStream?.connectionState ?? 'disconnected' : 'disconnected';
  }

  get clockTickTransport() { return this.wsStream?.clockTicks ?? null; }

  /**
   * Re-read the gateway's signal list on the open stream (plan-498): an
   * interface CONNECT created AFTER the stream opened (an FMU instance) adds
   * signals the stream neither receives nor sends until it has discovered
   * them. No-op while the stream is not connected.
   */
  async rediscoverStream(): Promise<void> {
    if (this.wsStream?.isConnected) await this.wsStream.rediscover();
  }

  /** Release of the CONNECT window opener (plan-2578 P4). */
  private offWindow: (() => void) | null = null;

  /**
   * The docked CONNECT window in the panel registry (W2/W11): model-independent
   * like the plugin, registered at init and on re-activation, released on
   * deactivation and dispose (plugins 4) — a switched-off plugin leaves `ui.panel.list`.
   * Its own windows (Settings, Log, Browse) come and go with it: their openers
   * do not wait for the lazily mounted panel (Codex P4-6).
   */
  private registerWindow(viewer: RVViewer | undefined): void {
    this.offWindow?.();
    const lpm = viewer?.leftPanelManager;
    const offDocked = registerDockedWindow(lpm, 'connect', {
      title: 'realvirtual CONNECT',
      open: () => { lpm!.open('connect', getStoredConnectPanelWidth()); },
    });
    const offSub = registerConnectSubWindows(lpm, { preloadHost: preloadConnectPanel });
    this.offWindow = () => { offSub(); offDocked(); };
    this.windowLpm = lpm;
  }
  private windowLpm: RVViewer['leftPanelManager'] | undefined;

  /** Deactivate / dispose: release the openers AND close what they opened (plugins 4, ui-surfaces 6). */
  private releaseWindows(): void {
    this.offWindow?.();
    this.offWindow = null;
    closeConnectWindows(this.windowLpm);
  }

  /** Start model-independent CONNECT discovery and state observation. */
  init(_viewer?: RVViewer, context?: PluginContext): void {
    this.context = context;
    this.registerWindow(_viewer);
    // A re-init supersedes whatever the previous one left running.
    this.cancelRetries();
    this.disposed = false;
    const snap = getConnectSnapshot();
    this.lastSeenServerUrl = snap.serverUrl;
    this.lastSeenState = snap.state;
    if (snap.state === 'connected') void refreshConnectAgentApproval();
    this.unsubscribe = subscribeConnectStore(() => this.onConnectStoreChanged());
    // A seat that moves to or from this tab opens or closes its write gate (plan-2365a).
    this.tabMayWrite = connectTabMayWrite(getConnectWriteSeat(), !usesDocumentLease() || connectModelValuesAllowed());
    const ownershipChanged = () => {
      const allowed = connectTabMayWrite(getConnectWriteSeat(), !usesDocumentLease() || connectModelValuesAllowed());
      const clear = allowed && !this.tabMayWrite;
      this.tabMayWrite = allowed;
      if (clear) clearConnectWriteDrops();
      this.syncWriteAttemptObserver();
      this.syncStream();
    };
    this.writeRefusalOn = true;
    this.syncWriteAttemptObserver(_viewer?.signalStore ?? null);
    this.unsubscribeSeat = subscribeConnectWriteSeat(ownershipChanged);
    this.unsubscribeLease = subscribeConnectLease(ownershipChanged);
    // plan-562: one owner for the status poll and one registration for the
    // write-gate / read-only / log commands the notices and the panel dispatch.
    ensureConnectCommandsRegistered();
    this.statusPoll?.dispose();
    this.statusPoll = new ConnectStatusPoll();
    const poll = this.statusPoll;
    if (isUsageLocked()) {
      // plan-2299: no status poll and no probe while the demo terms gate holds usage.
      void whenUsageGranted().then(() => {
        if (this.disposed || this.statusPoll !== poll) return;
        poll.start();
        this.maybeStartRetries();
      });
    } else {
      poll.start();
    }
    // plan-725 §2.7 — the HMI half of the project store's dependency inversion.
    // This plugin already knows both the gateway and the project, so it is where
    // the two are introduced; the project store itself stays free of CONNECT.
    installConnectActiveDocumentNotifier();
    // Coming back to the tab or regaining the network is the moment a gateway is
    // most likely to have appeared — probe then instead of waiting out the 60 s.
    if (typeof window !== 'undefined') window.addEventListener('online', this.handleWake);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleWake);
    }
    this.maybeStartRetries();
    // A deployment that names its shared gateway (`settings.json` `connectUrl`) uses it for every
    // browser that has not chosen one itself; the probe may then start without a first Connect.
    const configured = getAppConfig().connectUrl;
    if (configured) {
      void import('../core/hmi/connect-configured-gateway').then((m) => {
        if (this.disposed || !m.applyConfiguredGatewayUrl(configured)) return;
        this.configuredGateway = true;
        this.maybeStartRetries();
      });
    }
  }

  /** True once the deployment's `connectUrl` was applied in this page (see init). */
  private configuredGateway = false;

  /**
   * May a page-load probe touch the gateway at all?
   *
   * An explicit Disconnect is remembered across reloads — never probe against the user's will
   * (checked by the caller). On a hosted (non-loopback) origin a LOCAL gateway target may only
   * be auto-probed after the user connected explicitly at least once (hasUserConnectedBefore):
   * Chrome's Local Network Access prompt belongs to the explicit Connect click, never to a page
   * load. A stored NON-local gateway URL keeps auto-connecting as before — no browser prompt
   * exists for public targets. canSilentlyProbeGateway() stays as the second, permission-state-
   * based gate inside {@link attemptAutoConnect}.
   */
  private mayProbe(snap: ConnectSnapshot): boolean {
    // A use-case entry from the website on a hosted origin never probes a local gateway without a user action.
    if (isUseCaseEntry() && !isLoopbackOrigin()) return false;
    return isLoopbackOrigin()
      || (this.configuredGateway && !hasStoredServerUrl())
      || (hasStoredServerUrl()
        && (!isLocalGatewayTarget(snap.serverUrl) || hasUserConnectedBefore()));
  }

  /**
   * Last logged idle reason — every guard that silences the auto-reconnect logs WHY, but only
   * on a reason change, never per tick (debug-026: four agents of archaeology because all
   * gates failed without a trace).
   */
  private lastIdleReason: string | null = null;

  private logIdle(reason: string): void {
    if (this.lastIdleReason === reason) return;
    this.lastIdleReason = reason;
    console.info(`[connect] auto-reconnect idle: ${reason}`);
  }

  /** Arm the loop and fire the first probe, unless a guard forbids it right now. */
  private maybeStartRetries(): void {
    // Follower boot: no /health probe, no connectToServer, no status polling, no interface load (plan-2383).
    if (bootSkips('connect-gateway')) return;
    if (isUsageLocked() || this.retryArmed || this.disposed) return;
    const snap = getConnectSnapshot();
    // `error` is a retryable state, not a dead end: connectToServer() leaves it
    // behind after every failed attempt (connect-store.ts:959), so a loop that
    // only retried on `disconnected` would run exactly once (SOL-R1-1).
    if (snap.state !== 'disconnected' && snap.state !== 'error') return;
    if (hasAutoConnectOptOut()) {
      this.logIdle('user disconnected explicitly - click Connect to re-enable');
      return;
    }
    if (!this.mayProbe(snap)) {
      this.logIdle('silent probing needs one successful explicit Connect on this origin first');
      return;
    }
    this.retryArmed = true;
    this.retryStep = 0;
    this.scheduleAttempt(0);
  }

  /** Disarm the loop. An in-flight attempt settles quietly (it re-checks `retryArmed`). */
  private stopRetries(): void {
    this.retryArmed = false;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /** Disarm AND invalidate the in-flight attempt — nothing of it may land anymore. */
  private cancelRetries(): void {
    this.retryGeneration++;
    this.retryInFlight = false;
    this.stopRetries();
  }

  private scheduleAttempt(delayMs: number): void {
    if (!this.retryArmed) return;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const generation = this.retryGeneration;
    // Even an immediate retry waits for the next task: a failed Connect must
    // finish publishing `error` and dropping the stream before we probe again.
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.attemptAutoConnect(generation);
    }, delayMs);
  }

  /** Queue the next probe, advancing the backoff ladder (last step repeats forever). */
  private rearm(generation: number): void {
    if (generation !== this.retryGeneration || !this.retryArmed || this.disposed) return;
    const last = BOOT_RETRY_DELAYS_MS.length - 1;
    const delay = BOOT_RETRY_DELAYS_MS[Math.min(this.retryStep, last)];
    this.retryStep = Math.min(this.retryStep + 1, last);
    this.scheduleAttempt(delay);
  }

  /**
   * One silent probe. EVERY guard is re-evaluated here, not once at boot: an
   * explicit Disconnect (opt-out) or a revoked LNA permission has to stop the
   * loop at the next attempt, not only at the next page load.
   */
  private async attemptAutoConnect(generation: number): Promise<void> {
    if (generation !== this.retryGeneration || !this.retryArmed || this.retryInFlight) return;

    if (hasAutoConnectOptOut()) {
      this.logIdle('user disconnected explicitly - click Connect to re-enable');
      this.stopRetries();
      return;
    }
    const snap = getConnectSnapshot();
    if (snap.state === 'connected') { this.stopRetries(); return; }
    if (snap.state !== 'disconnected' && snap.state !== 'error') { this.rearm(generation); return; }
    if (!this.mayProbe(snap)) {
      this.logIdle('silent probing needs one successful explicit Connect on this origin first');
      this.stopRetries();
      return;
    }

    if (bootSkips('connect-gateway')) { this.stopRetries(); return; }
    this.retryInFlight = true;
    this.lastAttemptAt = Date.now();
    try {
      const ok = await (await import('../core/hmi/connect-config-ops')).canSilentlyProbeGateway();
      if (generation !== this.retryGeneration) return;
      if (!ok) {
        // The loop keeps ticking but never fetches: Chrome's applicable local network permission
        // is not 'granted', and only an explicit Connect (user gesture) may surface the prompt.
        this.logIdle('local network permission not granted - choose Allow if asked, or check site settings or policy, then connect again');
      } else {
        this.lastIdleReason = null;
      }
      const state = getConnectSnapshot().state;
      if (ok && (state === 'disconnected' || state === 'error')) await withOpContext(() => import('./connect-ops-viewer'), ops => ops.connectToServer());
    } catch {
      // Silent fail — the user can always connect manually from the CONNECT panel.
    } finally {
      // A cancel point already cleared the flag and moved the generation on; the
      // superseded attempt must not resurrect it.
      if (generation === this.retryGeneration) this.retryInFlight = false;
    }

    if (generation !== this.retryGeneration || this.disposed) return;
    if (getConnectSnapshot().state === 'connected') { this.stopRetries(); return; }
    this.rearm(generation);
  }

  /** Tab became visible / network came back → pull the next probe forward. */
  private readonly handleWake = (): void => {
    if (isUsageLocked() || !this.retryArmed || this.retryInFlight || this.disposed) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const since = Date.now() - this.lastAttemptAt;
    this.retryStep = 0;
    this.scheduleAttempt(since >= WAKE_MIN_SPACING_MS ? 0 : WAKE_MIN_SPACING_MS - since);
  };

  /** Store observer: keep the retry loop in step with what the user/gateway did. */
  private onConnectStoreChanged(): void {
    const snap = getConnectSnapshot();
    const previousState = this.lastSeenState;
    const previousUrl = this.lastSeenServerUrl;
    this.lastSeenState = snap.state;
    this.lastSeenServerUrl = snap.serverUrl;
    if (snap.state === 'connected' && (previousState !== 'connected' || snap.serverUrl !== previousUrl)) {
      void refreshConnectAgentApproval();
    }

    if (snap.serverUrl !== previousUrl) {
      // The target moved — a probe in flight belongs to the old gateway.
      this.cancelRetries();
    } else if (snap.state === 'connecting' && previousState !== 'connecting' && !this.retryInFlight) {
      // A Connect the user asked for; ours never reaches here (retryInFlight).
      this.cancelRetries();
    } else if (snap.state === 'connected') {
      this.stopRetries();
    }
    this.maybeStartRetries();
    this.syncStream();
    this.noteInterfacesChanged(snap);
  }

  // ── Reconcile: triggers, debounce, run ──

  /**
   * Which interfaces changed since the last run, as a reconcile request.
   *
   * The store replaces an interface object only on a genuine change (that is what lets
   * {@link syncStream} skip the metadata walk), so per-id identity is an exact "this one moved"
   * test — including a changed signal list and a changed topic list. An interface that DISAPPEARED
   * takes its Problems entries with it right away; its report is pruned by `reconcileInterfaces`.
   */
  private noteInterfacesChanged(snap: ConnectSnapshot): void {
    if (snap.interfaces === this.lastReconciledInterfaces) return;
    const previous = this.lastReconciledInterfaces;
    this.lastReconciledInterfaces = snap.interfaces;
    if (previous === null) {
      // First look at this gateway's configuration — everything is "changed".
      this.scheduleReconcile();
      return;
    }
    const before = new Map(previous.map((i) => [i.id, i]));
    for (const iface of snap.interfaces) {
      if (before.get(iface.id) !== iface) this.pendingReconcile.add(iface.id);
      before.delete(iface.id);
    }
    for (const goneId of before.keys()) clearSignalReconcileProblems(goneId);
    // A deletion alone still needs a run: the report map must lose the interface.
    if (this.pendingReconcile.size === 0 && before.size === 0) return;
    this.reconcileDebounce.schedule(undefined);
  }

  /** Model inputs remain countable while foreign ownership blocks discovery. */
  private updateModelInputs(): void {
    const count = this.streaming ? countModelPlcInputs(this.viewer?.signalStore) : 0;
    if (connectModelInputs.getSnapshot().count !== count) connectModelInputs.set({ count });
  }

  /** Request a reconcile of EVERY interface after the quiet window. */
  private scheduleReconcile(): void {
    this.updateModelInputs();
    this.reconcileEverything = true;
    this.reconcileDebounce.schedule(undefined);
  }

  /**
   * Recompute the requested reports and restate the Problems entries.
   *
   * Read-only by construction: it collects the model's signals, asks `reconcileSignals` and writes
   * nothing but the report map and the Problems list. Without a model there is nothing to compare,
   * so the reports and their entries are dropped instead of being computed against an empty model —
   * which would otherwise flood the panel with `plc-only` the moment a model is closed.
   */
  private runReconcile(): void {
    const ids = this.reconcileEverything ? undefined : [...this.pendingReconcile];
    this.reconcileEverything = false;
    this.pendingReconcile.clear();
    if (!this.viewer) {
      clearReconcileReports();
      clearSignalReconcileProblems();
      return;
    }
    if (ids && ids.length === 0) return;
    const model = collectModelPlcSignals(this.viewer);
    // Each model gets its own stream, even when the viewer is reused during a reload.
    const stream = this.wsStream;
    void import('./connect-signal-update-hints').then(hints => {
      if (!this.viewer || this.wsStream !== stream) return;
      this.clearUpdateHints = hints.clearSignalUpdateHints;
      hints.reportSignalUpdateHints(this.viewer, getConnectSnapshot().interfaces);
    }).catch(error => console.warn('[connect] signal update hints:', error));
    const reports = reconcileInterfaces(model, ids);
    for (const iface of getConnectSnapshot().interfaces) {
      if (isModelManagedInterfaceType(iface.type)) continue;
      const report = reports[iface.id];
      if (!report) continue;
      reportSignalReconcileProblems(report, creatablePlcOnly(report).map((e) => e.name));
    }
  }

  /** Subscribe the model-side triggers; called once per attached model. */
  private installReconcileTriggers(viewer: RVViewer): void {
    // A placement adds signal-carrying content WITHOUT a model load, so the model-loaded hooks
    // never see it (plan-589 §2.6) — this event is the only notice there is.
    this.reconcileUnsubs.push(viewer.on('layout-content-added', () => this.scheduleReconcile()));
    // Editor edits (add / delete / rename / Comment / OriginDataType) arrive here as ONE event
    // per undo-able operation, wave-collapsed by the editor sync.
    const offCatalog = viewer.signalStore?.onCatalogChanged(() => this.scheduleReconcile());
    if (offCatalog) this.reconcileUnsubs.push(offCatalog);
    const offBindings = viewer.signalBindingManager?.addBindingsChangedListener(() => this.scheduleReconcile());
    const offPlc = viewer.signalStore?.onPlcIndexChanged(() => this.scheduleReconcile());
    if (offBindings) this.reconcileUnsubs.push(offBindings);
    if (offPlc) this.reconcileUnsubs.push(offPlc);
  }

  /** Attach the current model to CONNECT's live signal stream. */
  onModelLoaded(result: LoadResult, viewer: RVViewer): void {
    if (bootSkips('connect-stream')) return;
    this.detachModel();
    // F17 blocks the stream for untrusted loads. Thomas, 2026-12-14: a share
    // decrypted with its fragment key and password has session trust. The REST
    // connection state remains model-independent.
    // hasModel is true by construction here — onModelLoaded IS the model arriving.
    if (this.context?.isModelLoadInProgress(result) !== false) {
      if (connectStreamBlock(true, viewer.loadTrust.trusted) !== null) return;
    } else if (connectStreamBlock(true, viewer.modelProvenance.trusted) !== null) return;
    this.viewer = viewer;
    this.syncWriteAttemptObserver();
    this.registeredProviders.clear();
    this.wsStream = new WebSocketRealtimeInterface();
    // The gateway is transport only: declare it an owner supplier BEFORE its first discovery, so its
    // own catalog can never be taken for an owner (plan-2406, Takeover = Signal).
    viewer.connectionMode?.interfaceOwners(this.wsStream.id, new Map());
    this.wsStream.onDocumentLeaseCapability = () => {
      if (getConnectLease().supported) return;
      this.wsStream?.setDocumentLeaseGate?.(false, false, null);
      void withOpContext(() => import('../core/hmi/connect-config-ops'), ops => ops.detectConnectDocumentLease())
        .catch(error => console.warn('[connect] document lease:', error)).finally(() => this.syncStream());
    };
    this.wsStream.setProviderProvenanceEnabled(false);
    this.wsStream.providerSnapshotApplied = () => connectModelValuesReadable() && hasLoadedConnectInterfaces();
    this.wsStream.onModelLoaded(result, viewer);
    if (usesDocumentLease()) void import('../core/hmi/connect-file-sync').then(m => m.syncConnectFileToContext());

    this.syncStream();
    // plan-589 F6: the model is the other half of the report, so its arrival is a trigger —
    // and its placements and editor edits are the triggers after that.
    this.installReconcileTriggers(viewer);
    this.scheduleReconcile();
  }

  /** Detach model-scoped streaming while preserving the REST connection state. */
  onModelCleared(_viewer: RVViewer): void {
    this.detachModel();
  }

  /**
   * plan-435: switching the plugin off must stop the live signal stream — that
   * IS its visible effect. Declared explicitly rather than leaning on the
   * `onModelCleared` fallback so the model bookkeeping stays intact: the model
   * has not gone anywhere, only this plugin has, and a later real
   * `clearModel()` must still reach `onModelCleared` (invariant 3 —
   * `detachModel()` is idempotent, so running it twice is safe).
   */
  onDeactivate(): void {
    this.releaseWindows();
    this.detachModel();
  }

  /** Re-attach the stream to the model that is still loaded. */
  onActivate(viewer: RVViewer): void {
    this.registerWindow(viewer);
    if (!viewer.modelProvenance.trusted) return;
    const result = viewer.lastLoadResult;
    if (result) this.onModelLoaded(result, viewer);
  }

  /** Open/close the live value stream so it follows the CONNECT REST connection state. */
  private syncStream(): void {
    if (bootSkips('connect-stream')) return;
    if (!this.viewer || !this.wsStream) return;
    const snap = getConnectSnapshot();

    const seat = getConnectWriteSeat();
    // Writes stop only when the seat is known to be elsewhere: an unclaimed seat (or one the host
    // configuration holds on nobody's behalf) is acquired by this tab's first write (delegation E4).
    const seatElsewhere = seat.supported && !seat.mine
      && (!!seat.failClosed || (!!seat.holder && seat.holder !== 'host'));
    const valuesAllowed = connectModelValuesAllowed() && !seatElsewhere;
    this.wsStream.setFlushIntervalMs?.(getConnectPerformance().level === 'Realtime'
      && connectModelValuesAllowed() ? 4 : 16);
    const readable = connectModelValuesReadable();
    const metadataContext = connectMetadataContext();
    const current = hasCurrentConnectInterfaces(metadataContext);
    this.viewer.signalStore?.setPlcIndex(this.projection.update(
      snap, metadataContext, readable, current && hasLoadedConnectInterfaces(),
    ));
    const visibleInterfaces = readable && current ? snap.interfaces : [];
    this.syncProviders({ ...snap, interfaces: visibleInterfaces });
    // The stream to the gateway stays connected when a source is switched off in CONNECT, and the
    // gateway keeps replaying that source's signals. Without a live source (switched off, not
    // connected, or reporting stale data) the takeover ends and the model is HELD in PLC — it does
    // not fall back to Simulation; a gateway without configured interfaces keeps the old behaviour.
    if (this.wsStream) {
      const live = visibleInterfaces.length === 0
        || visibleInterfaces.some((iface) => connectInterfaceLive(snap, iface));
      this.viewer?.connectionMode?.interfaceLive(this.wsStream.id, live);
      // A live gateway may still carry the last values of a stopped source: never replay those.
      this.viewer?.connectionMode?.interfaceStaleSignals(this.wsStream.id, connectStaleSignalNames(snap, visibleInterfaces));
    }

    this.wsStream.setDocumentLeaseGate?.(usesDocumentLease(), valuesAllowed, getConnectLease().leaseId, readable);
    // Routine status polls and list reordering keep the same set of running interfaces.
    this.wsStream.setWriteResyncInterfaces?.(JSON.stringify(visibleInterfaces
      .filter(iface => connectInterfaceLive(snap, iface)).map(iface => [iface.id, iface.type])
      .sort(([a], [b]) => a.localeCompare(b))));

    const wasStreaming = this.streaming;
    const shouldStream = snap.state === 'connected';

    if (!shouldStream) this.streamConsentDenied = false;
    if (shouldStream && !this.streaming && !this.streamConsentDenied) {
      this.streaming = true;
      const generation = ++this.streamGeneration;
      const stream = this.wsStream;
      const start = async () => {
        if (this.context && !await this.context.requestLiveAttach('connectStream')) {
          if (generation === this.streamGeneration) {
            this.streaming = false;
            this.streamConsentDenied = true;
            this.updateModelInputs();
          }
          return;
        }
        // The stream policy (write reconcile / performance level) loads beside the connect, never
        // in front of it: the socket opens in this tick, the policy joins once its chunk is in.
        void import('../interfaces/write-reconcile').then((runtime) => {
          if (generation !== this.streamGeneration || this.wsStream !== stream) return;
          this.streamPolicyOff();
          this.streamPolicyOff = runtime.watchConnectStream(() => this.syncStream());
        }).catch((e) => console.warn('[connect] stream policy unavailable:', e));
        await stream.connect(buildConnectWsSettings(snap.serverUrl));
        if (generation !== this.streamGeneration) stream.disconnect();
      };
      void start().catch(() => {
        if (generation === this.streamGeneration) {
          this.streaming = false;
          this.updateModelInputs();
          this.context?.setLiveAttachState('connectStream', false);
        }
      });
    } else if (!shouldStream && this.streaming) {
      this.streamGeneration++;
      this.streaming = false;
      this.context?.setLiveAttachState('connectStream', false);
      this.wsStream.disconnect();
    }
    if (wasStreaming !== this.streaming) this.updateModelInputs();
  }

  private syncProviders(snap: ConnectSnapshot): void {
    const store = this.viewer?.signalStore;
    if (!store) return;
    store.setProviderTransport(this.wsStream?.id, snap.interfaces.map(i => i.id));
    const desired = new Map<string, { source: SignalSourceRef; signals: Set<string> }>();
    for (const iface of snap.interfaces) {
      const connected = connectInterfaceLive(snap, iface);
      const register = (signal: string, topic?: string): void => {
        const source = {
          interfaceId: iface.id,
          ...(topic !== undefined ? { topic } : {}),
          signal,
        };
        const key = signalProviderKey(source);
        let provider = desired.get(key);
        if (!provider) {
          provider = { source, signals: new Set() };
          desired.set(key, provider);
        }
        provider.signals.add(signal);
        store.registerSignalProvider(source, connected);
      };
      for (const sig of iface.signals ?? []) register(sig.name);
      for (const topic of iface.topics ?? []) {
        for (const sig of topic.signals ?? []) register(sig.name, topic.topic);
      }
    }
    for (const [key, signals] of this.registeredProviders) {
      const source = this.registeredProviderSources.get(key)!;
      const next = desired.get(key);
      for (const signal of signals) {
        if (!next?.signals.has(signal)) store.unregisterSignalProviderSignal({ ...source, signal });
      }
      if (!next) store.unregisterSignalProvider(source);
    }
    this.registeredProviders.clear();
    this.registeredProviderSources.clear();
    for (const [key, provider] of desired) {
      this.registeredProviders.set(key, provider.signals);
      this.registeredProviderSources.set(key, provider.source);
    }
    // Provider changes drive takeover; the WebSocket gateway is transport only.
    if (this.wsStream) {
      const names = new Set<string>();
      for (const provider of desired.values()) for (const name of provider.signals) names.add(name);
      const options = { exclude: new Set([this.wsStream.id]), label: connectOwnerLabels(snap) };
      this.viewer?.connectionMode?.interfaceOwners(this.wsStream.id,
        new Map([...names].map(name => [name, signalOwnersFromProviders(store, name, options)])));
    }
  }

  // Forward the fixed-step ticks so the embedded interface flushes incoming values into the
  // SignalStore (onFixedUpdatePre) and pushes outgoing writes back to the gateway (onFixedUpdatePost).
  onFixedUpdatePre(dt: number): void {
    this.wsStream?.onFixedUpdatePre(dt);
  }

  onFixedUpdatePost(dt: number): void {
    this.wsStream?.onFixedUpdatePost(dt);
  }

  private detachModel(): void {
    this.projection = new ConnectPlcProjection();
    if (this.wsStream) this.viewer?.connectionMode?.interfaceOwners(this.wsStream.id, new Map());
    this.syncWriteAttemptObserver(null);
    this.streamGeneration++;
    this.context?.setLiveAttachState('connectStream', false);
    this.streamConsentDenied = false;
    const leavingStream = this.wsStream;
    if (leavingStream && usesDocumentLease()) {
      blockConnectDocumentValues();
      leavingStream.setDocumentLeaseGate?.(true, false, getConnectLease().leaseId);
      void transitionConnectDocument(null).finally(() => {
        if (getConnectLease().error !== LEASE_STOP_FAILED) leavingStream.dispose();
      });
    }
    const store = this.viewer?.signalStore;
    if (store) {
      for (const provider of this.registeredProviderSources.values()) {
        store.unregisterSignalProvider(provider);
      }
      store.setProviderTransport(undefined, []);
      store.setPlcIndex(undefined);
    }
    this.registeredProviders.clear();
    this.registeredProviderSources.clear();
    if (!usesDocumentLease()) this.wsStream?.dispose();
    this.wsStream = null;
    this.streaming = false;
    this.updateModelInputs();
    // A refusal belongs to the model that tried to write: the next model starts without one (plan-951).
    clearConnectWriteRefusals();
    this.viewer = null;
    // The report is a statement about THIS model; without one it has no subject (and its
    // `plc-only` entries would describe every configured signal as missing).
    this.reconcileDebounce.cancel();
    this.pendingReconcile.clear();
    this.reconcileEverything = false;
    this.lastReconciledInterfaces = null;
    for (const off of this.reconcileUnsubs) {
      try { off(); } catch { /* a dead subscription must not block teardown */ }
    }
    this.reconcileUnsubs = [];
    this.clearUpdateHints?.();
    this.clearUpdateHints = undefined;
    clearReconcileReports();
    clearSignalReconcileProblems();
  }

  dispose(): void {
    // Order matters: `disposed` first, so an attempt resolving during teardown
    // finds the flag set and writes nothing back into a dead plugin.
    this.disposed = true;
    this.releaseWindows();
    this.cancelRetries();
    if (typeof window !== 'undefined') window.removeEventListener('online', this.handleWake);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleWake);
    }
    this.statusPoll?.dispose();
    this.statusPoll = null;
    // The observation windows belong to a gateway session, not to the page.
    connectNoDataWatch.reset();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unsubscribeSeat?.();
    this.unsubscribeSeat = null;
    this.writeRefusalOn = false;
    this.streamPolicyOff();
    this.unsubscribeLease?.();
    this.unsubscribeLease = null;
    uninstallConnectActiveDocumentNotifier();
    this.detachModel();
  }
}
