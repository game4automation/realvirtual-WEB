// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** CONNECT synchronous state and lifecycle core (plan-2364). */

import { randomUuid } from '../engine/rv-random-uuid';
export { normalizeConnectInterface } from './rv-connect-interface-normalize';
import { skipsConnectGateway } from '../engine/rv-follower-flag';
import { createStore } from './create-store';
import { resetConnectPerformance } from './connect-performance';
import type {
  ConnectWriteResyncTransport,
  GatewayOriginLocation,
  ConnectSnapshot,
  RevealPageLocation,
  ConnectConfigRevision,
  ConnectConfigOpResult,
  ConnectConfigOp,
  ConnectConfigOpsCommit,
  ConnectInterfaceType,
  ConnectSignalSchema,
  ConnectInterfaceTypeDef,
  ConnectInterfaceSignal,
  ConnectInterface,
  ConnectSignalIssue,
  ConnectReadHealth,
  ConnectWriteHealth,
  ConnectInterfaceStatus,
  RagChatProvider,
  RagStatus,
  RagIndexState,
  RagRerankState,
  WireDiscoveredSignal,
  DiscoveredSignal,
  ConnectSignalRenameResult,
  SignalRenameProgress,
  ConnectSignalRenameOutcome,
  ConnectConfigPlanBase,
  ConnectMqttTopic,
  ConnectMirrorRule,
  ConnectSignalMapping,
  ConnectBridgesState,
  ConnectConfigNotice,
  ConnectProfileInfo,
  ConnectActiveDocumentState,
  SignalBindingRequest,
  SignalBindingOutcome,
} from './connect-types';
import { getLocalStorage, readLocalStorage, writeLocalStorage, removeLocalStorage } from '../rv-safe-storage';
import { connectModelValuesAllowed, connectModelValuesReadable, subscribeConnectLease, getConnectLease, resetConnectDocumentLease, connectDocumentContext, usesDocumentLease, blockConnectDocumentValues, syncConnectFolderLease } from './connect-document-lease';
import { resetConnectWriteSeat, getConnectWriteSeat } from './connect-write-seat';
import { clearLicenseStatus } from './license-store';
import { connectRestFetch, setConnectRestHooks } from './connect-rest';
import { getActiveEditTarget, getEditTargetVersion } from './rv-edit-target';
import { dataTypeKind, type ReconcileReport, reconcileSignals } from '../import/rv-signal-reconcile';
import { type ModelPlcSignal, type DiscoveredPlcTag, type AutoMapProtocol } from '../import/rv-plc-automap';
import { type S7Tag, deriveWireType, type ParsedTopic } from '../import/s7-tag-table';
import { isSourceConnected } from '../../interfaces/connect-source-status';
export { isSourceConnected };
import { getProjectStore } from '../project/project-store';
import { getOpenDocumentBase } from '../editor/active-asset-store';
import { createGenerationGuard, createTrailingEdgeDebounce } from '../../plugins/diagnose/debounce';
import { isUsageLocked, requireTermsForAction, needsTermsForAction, viewerService } from './usage-gate';
import { subscribeActiveDocumentView } from '../editor/active-document-view';


export const connectModelInputs = createStore<{ count: number }>({ count: 0 });
export const connectWriteDrops = createStore<{ count: number; cause: 'gate' | 'socket'; at: number }>({ count: 0, cause: 'gate', at: 0 });
export const connectWriteRefusals = createStore<{ count: number; at: number }>({ count: 0, at: 0 });
export function reportConnectWriteRefusal(): void {
  connectWriteRefusals.set({ count: connectWriteRefusals.getSnapshot().count + 1, at: Date.now() });
}
export function clearConnectWriteRefusals(): void {
  connectWriteRefusals.set({ count: 0, at: 0 });
}
export const connectWriteResyncResults = createStore<Record<string, string>>({});
let writeDropExpiry: ReturnType<typeof setTimeout> | undefined;
export function clearConnectWriteDrops(): void {
  clearConnectWriteRefusals();
  clearTimeout(writeDropExpiry);
  writeDropExpiry = undefined;
  connectWriteDrops.set({ count: 0 });
}
export function reportConnectWriteDrop(count: number, cause: 'gate' | 'socket'): void {
  if (count <= 0) return;
  const previous = connectWriteDrops.getSnapshot();
  connectWriteDrops.set({ count: previous.count + count, cause, at: Date.now() });
  clearTimeout(writeDropExpiry);
  writeDropExpiry = setTimeout(() => connectWriteDrops.set({ count: 0 }), 30_000);
}
const writeResyncTransports = new WeakMap<object, ConnectWriteResyncTransport>();
export function setConnectWriteResyncTransport(viewer: object, transport: ConnectWriteResyncTransport): void {
  writeResyncTransports.set(viewer, transport);
}
export function getConnectWriteResyncTransport(viewer: object): ConnectWriteResyncTransport | undefined {
  return writeResyncTransports.get(viewer);
}

/**
 * Interface types realvirtual WEB provisions itself from the MODEL (plan-498):
 * an `FMI` interface is created, fed and released by the FMU provisioning
 * plugin from the `Fmu` components of the open scene (`POST /fmu/instances`,
 * leases). The CONNECT panel shows them read-only and does not offer them in
 * "Add Interface" — a hand-made copy would fight the plugin over the config.
 */
export function isModelManagedInterfaceType(type: string): boolean {
  return type === 'FMI';
}

/** One-line explanation shown wherever a model-managed interface cannot be edited. */
export const MODEL_MANAGED_INTERFACE_HINT =
  'Managed by the model — attach an FMU to a node in the asset editor; realvirtual starts it here.';

// ── Constants ──────────────────────────────────────────────────────────

const LS_KEY_URL = 'rv-connect-url';

/**
 * Set when the user disconnected explicitly in the CONNECT panel. Without it the page-load
 * auto-probe (ConnectPlugin.init) reconnects on the next reload, which reads as "Disconnect does
 * nothing". Cleared on every explicit connect attempt.
 */
const LS_KEY_AUTOCONNECT_OPTOUT = 'rv-connect-autoconnect-optout';

/**
 * Set once the user pressed Connect in the CONNECT panel AND the connection succeeded. The
 * page-load auto-probe requires it before touching a LOCAL gateway target from a hosted (public)
 * origin: Chrome's Local Network Access prompt must appear at most once, at the moment the user
 * explicitly asked for the connection — never unprompted on a page load. A fresh browser
 * therefore never sees the prompt automatically, whatever `canSilentlyProbeGateway` concludes.
 */
const LS_KEY_USER_CONNECTED = 'rv-connect-user-connected';

/**
 * Gateway URL for a browser whose page origin says nothing useful — a hosted deploy, or an origin
 * without an http(s) scheme. 5100 is CONNECT's own default port.
 */
export const FALLBACK_GATEWAY_URL = 'http://127.0.0.1:5100';

/**
 * Name of the cookie CONNECT sets on every document it serves itself (plan-426).
 *
 * It carries no secret — the value is the constant `1` — and it is deliberately not httpOnly,
 * because this code is its only consumer. Frozen together with the C# side
 * (`RemoteHmiLink.OriginMarkerCookieName`): an older CONNECT simply never sets it, and an older
 * viewer simply never looks, so both mixed combinations behave exactly like before this existed.
 */
export const ORIGIN_MARKER_COOKIE = 'rv_connect_origin';

/** `document.cookie`, or an empty string wherever there is no document to ask. */
function readDocumentCookie(): string {
  try {
    return typeof document === 'undefined' ? '' : document.cookie;
  } catch {
    return '';
  }
}

/**
 * True when this page was served BY a CONNECT gateway — which makes the page origin the gateway.
 *
 * Only CONNECT itself can set this marker, which is the whole point: "the page origin is the
 * gateway" and "the page is hosted somewhere else and the gateway is elsewhere" are otherwise
 * indistinguishable from inside the browser, and guessing wrong breaks one of the two groups.
 *
 * @param cookie Cookie string to read instead of `document.cookie` — for tests.
 */
export function isServedByConnectOrigin(cookie?: string): boolean {
  const source = cookie ?? readDocumentCookie();
  return source
    .split(';')
    .some((entry) => entry.trim() === `${ORIGIN_MARKER_COOKIE}=1`);
}

/**
 * Default gateway URL for a browser that has never been told one.
 *
 * Since plan-363 CONNECT is the only local web server: it either serves the HMI itself (embedded)
 * or proxies the Vite dev server under its OWN port, so a loopback page origin *is* the gateway —
 * and it is the only thing that knows which port that is. The former hard-coded `localhost:5100`
 * was wrong for every instance running elsewhere (worktree sessions put CONNECT on 15363 / 15365),
 * which are exactly the installations where nobody should have to type a URL first.
 *
 * A non-loopback origin keeps the localhost fallback: a hosted WEB (user group 4) talks to a
 * CONNECT on the operator's own machine, never to itself.
 *
 * One consequence worth knowing: in the documented Node-bridge emergency fallback, where Vite is
 * started bare on 5173 instead of through CONNECT, this derives `localhost:5173` — which answers
 * with the viewer, not with a gateway. {@link connectToServer} recovers from that on its own: an
 * HTML answer on `/health` is recognised as "no gateway here", CONNECT's default port is asked
 * once, and a healthy answer there is adopted and persisted. Only a URL the user typed is left
 * untouched — see {@link shouldAdoptFallbackGateway}.
 *
 * @param servedByConnect Whether CONNECT served this very page (plan-426). When it did, the page
 *   origin IS the gateway whatever the hostname says — that is the second device on the LAN, which
 *   reaches the gateway at `http://192.168.x.y:5100` and would otherwise look for it on its own
 *   localhost. The parameter stays an argument rather than a DOM read so this function remains
 *   pure; {@link defaultGatewayUrl} is the one place that consults the browser.
 */
export function deriveDefaultGatewayUrl(
  loc: GatewayOriginLocation, servedByConnect: boolean,
): string {
  if (!/^https?:$/.test(loc.protocol)) return FALLBACK_GATEWAY_URL;
  if (servedByConnect) return loc.origin;
  return isLoopbackHostname(loc.hostname) ? loc.origin : FALLBACK_GATEWAY_URL;
}

/** The gateway URL for this browser, marker cookie included. Never throws. */
export function defaultGatewayUrl(): string {
  try {
    return deriveDefaultGatewayUrl(window.location, isServedByConnectOrigin());
  } catch {
    return FALLBACK_GATEWAY_URL;
  }
}

// ── Module-level Store ─────────────────────────────────────────────────

type Listener = () => void;

/**
 * The gateway URL the store boots with: a remembered one wins, otherwise the derived default.
 *
 * Split out from {@link _readInitialUrl} so the bootstrap seam itself is testable (plan-426): the
 * marker cookie only helps if it is consulted at THIS moment — module load — which is why the
 * asynchronously delivered app config could not carry it.
 */
export function resolveInitialGatewayUrl(
  stored: string | null, loc: GatewayOriginLocation, servedByConnect: boolean,
): string {
  return stored || deriveDefaultGatewayUrl(loc, servedByConnect);
}

function _readInitialUrl(): string {
  try {
    return resolveInitialGatewayUrl(
      getLocalStorage()!.getItem(LS_KEY_URL), window.location, isServedByConnectOrigin());
  } catch {
    return defaultGatewayUrl();
  }
}

export const _store = createStore<ConnectSnapshot>({
  leaseId: null,
  serverUrl: _readInitialUrl(),
  state: 'disconnected',
  errorMessage: '',
  errorKind: undefined,
  serverVersion: '',
  serverBuild: '',
  serverBuildDate: '',
  gatewayUnreachable: false,
  lastStatusUpdate: 0,
  interfaces: [],
  interfaceStatus: {},
  activeProfile: null,
  activeProfileModel: null,
  availableTypes: null,
  activeInterfaceId: null,
  discoveredSignals: [],
  discoveryLoading: false,
  updateSupported: false,
  updateReason: null,
  revealSupported: false,
  autoMapReport: null,
  autoMapBusy: false,
  reconcileReports: {},
  logOpen: false,
  editInterfaceId: null,
  optionsRequest: null,
});

let lastLeaseAllowed = connectModelValuesAllowed();
let lastLeaseReadable = connectModelValuesReadable();
subscribeConnectLease(() => {
  const allowed = connectModelValuesAllowed();
  const readable = connectModelValuesReadable();
  const admissionChanged = allowed !== lastLeaseAllowed || readable !== lastLeaseReadable;
  lastLeaseAllowed = allowed;
  lastLeaseReadable = readable;
  const leaseId = getConnectLease().leaseId;
  const changed = leaseId !== _store.getSnapshot().leaseId;
  if (!changed) { if (admissionChanged) _store.notify(); return; }
  _acceptedInterfaceContext = undefined;
  _interfacesLoaded = false;
  _interfacesWrittenSeq = ++_configSeq;
  _store.set({ leaseId });
  // Reload unchanged configurations on activation, never on release.
  if (leaseId && _store.getSnapshot().state === 'connected') {
    _configForce = true;
    _kickConfigRefresh();
  }
  if (changed && leaseId && _activeDocumentIdentity().id) _kickConnectFile();
});

// ── React Integration (useSyncExternalStore) ───────────────────────────

export function subscribeConnectStore(listener: Listener): () => void {
  return _store.subscribe(listener);
}

export function getConnectSnapshot(): ConnectSnapshot {
  return _store.getSnapshot();
}

// ── Viewer mode + source→connected heuristic (plan-234 §10-B) ──────────

/**
 * Viewer operating mode as consumed by {@link SignalStore.getActivity}.
 * Derived here (there is no global `mode` getter in the code): the CONNECT
 * gateway is a Direct REST/MQTT path to the PLC (no Unity in the loop), so a
 * connected gateway means `'direct'`; nothing connected means `'standalone'`.
 * (`'live'` — a WebSocket-Realtime link to a running Unity — is reported by the
 * interface layer via {@link deriveViewerMode} when an interface manager is
 * involved; this pure helper only knows the CONNECT snapshot.)
 */
export function deriveViewerModeFromConnect(snap: ConnectSnapshot): 'standalone' | 'direct' {
  return snap.state === 'connected' && !snap.gatewayUnreachable ? 'direct' : 'standalone';
}

/** Live convenience wrapper around {@link deriveViewerModeFromConnect}. */
export function getViewerMode(): 'standalone' | 'live' | 'direct' {
  return deriveViewerModeFromConnect(_store.getSnapshot());
}

/** Live convenience wrapper around {@link isSourceConnected}. */
export function isSourceConnectedLive(source: string): boolean {
  return isSourceConnected(_store.getSnapshot(), source);
}

// ── URL Management ─────────────────────────────────────────────────────

/**
 * True when this browser holds an explicitly configured gateway URL
 * (the user connected via the ConnectPanel at least once).
 */
export function hasStoredServerUrl(): boolean {
  return !!readLocalStorage(LS_KEY_URL);
}

/**
 * True when the user disconnected explicitly and has not connected again since. The page-load
 * auto-probe honours this, so a Disconnect survives a reload.
 */
export function hasAutoConnectOptOut(): boolean {
  return readLocalStorage(LS_KEY_AUTOCONNECT_OPTOUT) === '1';
}

export function _setAutoConnectOptOut(optOut: boolean): void {
  try {
    if (optOut) writeLocalStorage(LS_KEY_AUTOCONNECT_OPTOUT, '1');
    else removeLocalStorage(LS_KEY_AUTOCONNECT_OPTOUT);
  } catch { /* ignore */ }
}

/**
 * True once the user connected explicitly (Connect button / Enter in the URL field) with
 * success at least once in this browser. See {@link LS_KEY_USER_CONNECTED} for why the
 * auto-probe insists on this before contacting a local gateway from a hosted origin.
 */
export function hasUserConnectedBefore(): boolean {
  return readLocalStorage(LS_KEY_USER_CONNECTED) === '1';
}

export function _recordUserConnected(): void {
  writeLocalStorage(LS_KEY_USER_CONNECTED, '1');
}

/** Loopback host names, in the spellings a URL or `window.location` can carry. */
export function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || /^127(?:\.\d{1,3}){3}$/.test(hostname)
    || hostname === '::1' || hostname === '[::1]';
}

/**
 * True when the page itself is served from a loopback origin — since plan-363 that means CONNECT
 * served it, either from its embedded build or through its dev-server proxy. Only such origins may
 * silently probe a local gateway; a hosted deploy (web.realvirtual.io) probing localhost would
 * trigger Chrome's Local Network Access permission prompt on every customer visit.
 */
export function isLoopbackOrigin(): boolean {
  return isLoopbackHostname(window.location.hostname);
}

/**
 * True when the given gateway URL targets localhost or a private/link-local
 * address — exactly the targets Chrome's Local Network Access permission
 * ("Auf andere Apps und Dienste auf diesem Gerät zugreifen") applies to.
 *
 * ⚠️ This is **not** a leftover of the two-server era that plan-363 ended. It serves user group 4
 * — a WEB hosted on a public origin driving a CONNECT on the operator's own machine — which is the
 * one supported arrangement where page origin and gateway are genuinely different hosts. Deleting
 * it would put the browser's permission prompt back on every page load for those installations.
 */
export function isLocalGatewayTarget(url: string): boolean {
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h === '::1' || h.endsWith('.local')) return true;
    return /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);
  } catch {
    return false;
  }
}

/**
 * May the "Show in Explorer" verb be offered right now?
 *
 * ## Two independent conditions, and the second is not about permission
 *
 * The gateway's `revealSupported` says the ACTION exists (a file manager, a project root). It says
 * nothing about *whose screen* the window would appear on — and that is the failure this rule
 * exists for: CONNECT refuses every non-loopback PEER, but a viewer opened over Tailscale on a
 * tablet still reaches its CONNECT through a locally-forwarded port and would get a 204 for a
 * window that opens on the machine in the plant. So the page itself must be local too:
 *
 * - `location.hostname` is `localhost` / `127.0.0.1` — the page runs on the gateway's machine, or
 * - the gateway origin IS the page origin — CONNECT served this very page, which is the plan-363
 *   embedded/dev-proxy arrangement and the same machine by construction.
 *
 * Deliberately NOT {@link isLocalGatewayTarget}: that predicate answers "does Chrome's Local
 * Network Access prompt apply", and it says yes for a whole `192.168.x` LAN — every one of which
 * is a different desk.
 */
export function canRevealInExplorer(
  revealSupported: boolean,
  gatewayUrl: string,
  loc: RevealPageLocation,
): boolean {
  if (!revealSupported) return false;
  if (loc.hostname === 'localhost' || loc.hostname === '127.0.0.1') return true;
  try {
    return new URL(gatewayUrl).origin === loc.origin;
  } catch {
    return false;
  }
}

/** {@link canRevealInExplorer} against the live snapshot and the live page origin. */
export function canRevealInExplorerNow(): boolean {
  const snap = _store.getSnapshot();
  if (snap.state !== 'connected') return false;
  try {
    return canRevealInExplorer(snap.revealSupported, snap.serverUrl, window.location);
  } catch {
    return false;
  }
}

export function setServerUrl(url: string): void {
  writeLocalStorage(LS_KEY_URL, url);
  const changed = _store.getSnapshot().serverUrl !== url;
  if (changed) {
    resetConnectDocumentLease();
    resetConnectWriteSeat();
    // A `/status` answer still in flight belongs to the previous gateway.
    _statusGeneration++;
    clearLicenseStatus();
    // A different gateway gets its own verdict on the active-document route,
    // and owes the card nothing the previous one reported.
    _activeDocumentUnsupported = false;
    clearActiveDocumentState();
    // A config refresh (or explicit load) still in flight belongs to the previous gateway (plan-2024).
    _resetConfigRefresh();
  }
  // Retire the previous gateway's options in the same notification as its URL.
  _store.set(changed ? { serverUrl: url, optionsRequest: null } : { serverUrl: url });
}

// ── REST API Helpers ───────────────────────────────────────────────────

/**
 * A URL answered 200 with something that is not JSON — so whatever sits there, it is not a
 * CONNECT gateway.
 *
 * The case that matters is the documented Node-bridge fallback: Vite started bare on 5173, the
 * customer opens `localhost:5173`, {@link deriveDefaultGatewayUrl} derives that same origin as
 * the gateway, and `/health` is answered by Vite's SPA fallback with `index.html`. Blindly
 * calling `resp.json()` then surfaced the raw parser text ("Unexpected token '<' …"), which
 * names neither the state nor the cure.
 */
export class NonGatewayResponseError extends Error {
  /** Base URL that answered like a web server instead of a gateway. */
  readonly baseUrl: string;
  constructor(baseUrl: string, contentType: string) {
    super(`${baseUrl} answered with ${contentType || 'a non-JSON body'} instead of JSON`);
    this.name = 'NonGatewayResponseError';
    this.baseUrl = baseUrl;
  }
}

// plan-2284: config-write door, hooked by the lazy connect-file-sync in push mode.
export type ConfigWriteHook = (url: string, init: RequestInit | undefined, path: string) => Promise<Response>;
let _configWriteHook: ConfigWriteHook | null = null;
export function setConnectConfigWriteHook(hook: ConfigWriteHook | null): void { _configWriteHook = hook; }
export const _refused = (err: unknown): boolean => (err as Error)?.name === 'ConnectConfigWriteRefusedError';

export interface ConnectErrorBody {
  error?: string;
  code?: string;
  message?: string;
  limit?: number;
  maxSignals?: number;
  admitted?: number;
  admittedSignals?: number;
  inUse?: number;
  /** How many NEW signal names the rejected request asked for (DiscoveryEndpoints bind 400). */
  requestedSignals?: number;
  /** The signal names that did not fit — its length is the fallback for `requestedSignals`. */
  rejected?: string[];
  collisions?: Array<{ signal?: string; existingInterfaceId?: string }>;
  /** Mirror/mapping validation errors from MirrorResolver.Validate. */
  details?: string[];
  /** `409 address-already-bound` (bind, plan-2595): the address, its container and the signal that holds it. */
  protocolAddress?: string;
  topic?: string;
  signalName?: string;
  existingSignal?: string;
}

type ConnectErrorFormatter = (body: ConnectErrorBody) => string;

/** Operator-facing copy for stable backend error codes. Keep the recovery action beside the code. */
const CONNECT_ERROR_MESSAGES: Readonly<Record<string, ConnectErrorFormatter>> = {
  'lease-required': () =>
    'CONNECT is controlled by another browser tab - close that tab or wait until it releases CONNECT, then try again.',
  LICENSE_REQUIRED: () =>
    'This gateway needs registration before it serves signals - use Register free at the top of the CONNECT panel.',
  SIGNAL_LIMIT_REACHED: (body) => {
    const limit = [body.limit, body.maxSignals].find((value) => Number.isFinite(value));
    const inUse = [body.admittedSignals, body.admitted, body.inUse]
      .find((value) => Number.isFinite(value));
    // A rejected bind knows how many names it asked for, so say it: admission is all-or-nothing,
    // and "27 selected, 20 free" is the only phrasing that tells the operator nothing was bound
    // and by how much to trim. Requests without that count keep the older, shorter copy.
    const requested = [body.requestedSignals, body.rejected?.length]
      .find((value) => Number.isFinite(value));
    if (limit !== undefined && inUse !== undefined && requested !== undefined) {
      const free = Math.max(0, limit - inUse);
      return `Signal limit reached: ${requested} new signals selected, only ${free} of ${limit} free`
        + ' - upgrade the license or select fewer.';
    }
    return limit !== undefined && inUse !== undefined
      ? `Signal limit reached (${inUse} of ${limit} in use) - upgrade or remove signals.`
      : 'Signal limit reached - upgrade or remove signals.';
  },
  // plan-2595: one address of a container can be bound only once (DiscoveryEndpoints bind 409).
  'address-already-bound': (body) => (body.protocolAddress && body.existingSignal
    ? `${body.protocolAddress} is already bound as ${body.existingSignal} - nothing was added. Deselect it or bind it under that name.`
    : 'This address is already bound to another signal - nothing was added.'),
};

/** Convert a backend code (or a message beginning with one) into actionable operator copy. */
export function humanizeConnectError(error: string, body: ConnectErrorBody = {}): string {
  // Lease refusals use a lowercase, hyphenated body.error rather than body.code.
  const code = body.code ?? (Object.hasOwn(CONNECT_ERROR_MESSAGES, body.error ?? error)
    ? body.error ?? error : error.match(/^[A-Z][A-Z0-9_]+/)?.[0]);
  const formatter = code ? CONNECT_ERROR_MESSAGES[code] : undefined;
  return formatter ? formatter(body) : error;
}

const CONNECT_WORKER_STATUS_LABELS: Readonly<Record<string, string>> = {
  SignalLimitExceeded: 'Signal limit',
  WaitingForDocument: 'Waiting for document',
  LicenseRequired: 'License required',
};

/** Human-readable worker status for tooltips and accessible names; raw status stays available for logic. */
export function humanizeConnectWorkerStatus(status: string): string {
  return CONNECT_WORKER_STATUS_LABELS[status] ?? status;
}

/** Response headers of every `GET /config*` and of `POST /config/ops`. */
export const CONFIG_REVISION_HEADER = 'X-Config-Revision';
export const CONFIG_INSTANCE_HEADER = 'X-Config-Instance';

/** The revision a response carries, or null (older gateway, mocked response without headers). */
export function readConfigRevision(resp: Pick<Response, 'headers'> | null | undefined): ConnectConfigRevision | null {
  const headers = resp?.headers;
  if (!headers || typeof headers.get !== 'function') return null;
  const raw = headers.get(CONFIG_REVISION_HEADER);
  const instance = headers.get(CONFIG_INSTANCE_HEADER);
  if (!raw || !instance) return null;
  const revision = Number(raw);
  return Number.isFinite(revision) ? { revision, instance } : null;
}

/** Said to the user when a write meets a configuration that moved on since it was loaded. */
export const CONNECT_CONFIG_CONFLICT_MESSAGE =
  'The CONNECT configuration was changed elsewhere (another tab, the tray or an AI tool) since it was '
  + 'loaded. Nothing was saved. The current configuration has been reloaded — check it and save again.';

/** Said where an action needs the write core and the gateway is older. */
export const CONNECT_OPS_REQUIRED_MESSAGE =
  'This needs a newer realvirtual CONNECT (configuration write core, POST /config/ops) — update CONNECT and try again.';

/** `409 revision-conflict`: nothing happened; the caches were reloaded before this was thrown. */
export class ConnectConfigConflictError extends Error {
  readonly code = 'revision-conflict';
  constructor(message = CONNECT_CONFIG_CONFLICT_MESSAGE) {
    super(message);
    this.name = 'ConnectConfigConflictError';
  }
}

/** `400 ops-rejected`: one operation or the end-state validation failed; nothing happened. */
export class ConnectConfigOpsRejectedError extends Error {
  readonly code = 'ops-rejected';
  readonly errors: string[];
  readonly results: ConnectConfigOpResult[];
  constructor(errors: string[], results: ConnectConfigOpResult[]) {
    super(`CONNECT rejected the change, nothing was saved: ${errors.length > 0 ? errors.join('; ') : 'validation failed'}`);
    this.name = 'ConnectConfigOpsRejectedError';
    this.errors = errors;
    this.results = results;
  }
}

/** Said when a batch's answer broke off: whether it was saved is unknown. */
export const CONNECT_CONFIG_OUTCOME_UNKNOWN_MESSAGE =
  'Result unknown: the answer from CONNECT broke off, so it is not known whether the change was saved. '
  + 'The current configuration has been reloaded — check it before saving again.';

/** The answer of a batch broke off (or was not CONNECT's): it may have been committed. Reloaded before thrown. */
export class ConnectConfigOutcomeUnknownError extends Error {
  readonly code = 'outcome-unknown';
  constructor(message = CONNECT_CONFIG_OUTCOME_UNKNOWN_MESSAGE) {
    super(message);
    this.name = 'ConnectConfigOutcomeUnknownError';
  }
}

/** A batch over CONNECT's size limits (`connect-ops-limits.ts`): nothing was sent. */
export class ConnectConfigLimitError extends Error {
  readonly code = 'ops-limit';
  constructor(message: string) {
    super(message);
    this.name = 'ConnectConfigLimitError';
  }
}

/** Said when a preview was computed on a configuration that is no longer the shown one. */
export const CONNECT_PLAN_STALE_MESSAGE =
  'The CONNECT configuration changed since this preview was computed (or another gateway is connected). '
  + 'Nothing was saved — compute the preview again and check it.';

/** A fill / import plan whose base (revision, instance, gateway) is not the current one: nothing sent. */
export class ConnectConfigPlanStaleError extends Error {
  readonly code = 'plan-stale';
  constructor(message = CONNECT_PLAN_STALE_MESSAGE) {
    super(message);
    this.name = 'ConnectConfigPlanStaleError';
  }
}

/** Revision of the interfaces / bridges this tab shows (null = unknown: older gateway or a local write). */
let _interfacesRevision: ConnectConfigRevision | null = null;
let _bridgesRevision: ConnectConfigRevision | null = null;
/** Does the current gateway target have `/config/ops`? null = not probed yet. */
let _opsSupport: boolean | null = null;

/** Revision of the shown interface list and bridges (for diagnosis and tests). */
export function getConnectConfigRevisions(): { interfaces: ConnectConfigRevision | null; bridges: ConnectConfigRevision | null } {
  return { interfaces: _interfacesRevision, bridges: _bridgesRevision };
}

/** Whether the connected CONNECT has the write core (`true`), lacks it (`false`) or was not asked yet (`null`). */
export function getConnectOpsSupport(): boolean | null {
  return _opsSupport;
}

/** What a batch is based on: the interface list, the bridges, or an explicit revision (rename step 2). */
export type OpsBase = 'interfaces' | 'bridges' | { explicit: ConnectConfigRevision | null };

export function _expectedRevision(base: OpsBase): ConnectConfigRevision | null {
  if (base === 'interfaces') return _interfacesRevision;
  if (base === 'bridges') return _bridgesRevision;
  return base.explicit;
}

/** Error codes only the write core answers with — a 4xx/5xx carrying one proves the endpoint exists. */
export const OPS_KNOWN_CODES = new Set([
  'persist-failed', 'revision-conflict', 'ops-rejected', 'invalid-request', 'payload-too-large', 'unsupported-charset', 'CONFIG_BUSY',
]);

/**
 * Body of a `/config/ops` answer. `read-failed` = the connection broke while the body was read
 * (after the status line — the batch may have been committed); `invalid` = a body that is not JSON.
 */
export type OpsBody =
  | { kind: 'json'; body: Record<string, unknown> | null }
  | { kind: 'invalid' }
  | { kind: 'read-failed' };

/** Does a response say "JSON" in its content type? */
export function _isJsonResponse(resp: Response): boolean {
  const type = typeof resp.headers?.get === 'function' ? resp.headers.get('Content-Type') ?? '' : '';
  return /json/i.test(type);
}

/** Does a batch touch the bridges (mirror / mapping ops)? */
export function _opsTouchBridges(ops: readonly ConnectConfigOp[]): boolean {
  return ops.some(o => o.op.startsWith('mirror.') || o.op.startsWith('mapping.'));
}

/** Does a batch touch the interface list (every op that is not a bridge op)? */
export function _opsTouchInterfaces(ops: readonly ConnectConfigOp[]): boolean {
  return ops.some(o => !o.op.startsWith('mirror.') && !o.op.startsWith('mapping.'));
}

/**
 * After an accepted batch: a part whose shown revision was exactly the one the batch was based on is
 * now at the batch's revision — nobody else wrote in between, the gateway checked that.
 */
export function _advanceRevisions(expected: ConnectConfigRevision | null, commit: ConnectConfigOpsCommit): void {
  if (commit.outcome !== 'committed' || !expected || !commit.instance || !Number.isFinite(commit.revision)) return;
  const next: ConnectConfigRevision = { revision: commit.revision, instance: commit.instance };
  const same = (r: ConnectConfigRevision | null) =>
    !!r && r.instance === expected.instance && r.revision === expected.revision;
  if (same(_interfacesRevision)) _interfacesRevision = next;
  if (same(_bridgesRevision)) _bridgesRevision = next;
}

// ── Actions ────────────────────────────────────────────────────────────

/**
 * Abort a /health probe after this long. A silently dropped connection (firewall eats SYNs
 * without RST) otherwise parks `connectToServer` in 'connecting' for the OS default timeout —
 * and while the boot probe is in flight, `retryInFlight` blocks even the visibility/online
 * wake trigger (debug-026).
 */
export const HEALTH_TIMEOUT_MS = 5000;

/**
 * May the failing gateway URL be swapped for CONNECT's default port, or was it the user's choice?
 *
 * Only a *derived* URL may be replaced silently. A URL the user entered stays untouched even when
 * nothing answers there — connecting somewhere else than what the settings dialog shows would be
 * worse than the error. The stored value is the discriminator: absent means nothing was ever
 * chosen, and a stored value equal to the derived one is indistinguishable from the derivation
 * (and equally safe to re-derive).
 *
 * A hosted (non-loopback) origin derives {@link FALLBACK_GATEWAY_URL} already, so the first
 * condition also keeps that case from asking the same port twice.
 *
 * Pure and exported for tests: the page origin cannot be stubbed in browser-mode vitest.
 */
export function shouldAdoptFallbackGateway(
  attemptedUrl: string,
  derivedUrl: string,
  storedUrl: string | null,
): boolean {
  if (attemptedUrl === FALLBACK_GATEWAY_URL) return false;
  if (attemptedUrl !== derivedUrl) return false;
  return storedUrl === null || storedUrl === attemptedUrl;
}

/** {@link shouldAdoptFallbackGateway} against the live page origin and `localStorage`. */
export function _mayAdoptFallbackGateway(attemptedUrl: string): boolean {
  let stored: string | null = null;
  stored = readLocalStorage(LS_KEY_URL);
  return shouldAdoptFallbackGateway(attemptedUrl, defaultGatewayUrl(), stored);
}

let hasFetchedConnectThisSession = false;
let connectNewsFetchInFlight = false;

/** A gateway that answered 404 has no catalog at all — stop asking it (reset on each connect). */
let _interfaceTypesUnsupported = false;
/** Guard so {@link ensureInterfaceTypes} cannot stack retries while one is already running. */
let _interfaceTypesFetchInFlight = false;

/**
 * Signal-authoring schema for an interface type, or null when the connected gateway does not
 * advertise one (older gateway → no manual signal editing, legacy browse behavior).
 */
export function getSignalSchema(type: ConnectInterfaceType | string): ConnectSignalSchema | null {
  const def = _store.getSnapshot().availableTypes?.find(t => t.type === type);
  return def?.signals ?? null;
}

/**
 * The interface types to offer in the Add-Interface flow: the connected gateway's own catalog
 * when it advertises one, else the static compile-time registry (older gateways).
 */
let _interfaceTypeDefaults: ConnectInterfaceTypeDef[] = [];
let _interfaceTypeDefaultsLoad: Promise<void> | null = null;
/** The lazy panel installs the fallback catalog before its first render. */
export function setConnectInterfaceTypeDefaults(types: ConnectInterfaceTypeDef[]): void {
  _interfaceTypeDefaults = types;
}
/** Load fallback metadata and settings only when a caller actually needs them. */
export function loadConnectInterfaceTypeDefaults(): Promise<void> {
  return _interfaceTypeDefaultsLoad ??= import('./connect-profiles').then(({ CONNECT_INTERFACE_TYPES }) => {
    setConnectInterfaceTypeDefaults(CONNECT_INTERFACE_TYPES);
    _store.set({});
  }).catch(error => { _interfaceTypeDefaultsLoad = null; throw error; });
}
export function getAvailableInterfaceTypes(): ConnectInterfaceTypeDef[] {
  const available = _store.getSnapshot().availableTypes;
  if (available) return available;
  if (!_interfaceTypeDefaults.length) void loadConnectInterfaceTypeDefaults().catch(_reportLazyOpError);
  return _interfaceTypeDefaults.filter(def => !def.gatewayOnly);
}
/** Includes gateway-only presets for labels; creation still uses the filtered getter. */
export function getConnectInterfaceTypeDefaults(): ConnectInterfaceTypeDef[] {
  return _interfaceTypeDefaults;
}

/** Capture the write's destination before loading code; never retarget it after the await. */
export async function withOpContext<Module, Result>(
  load: () => Promise<Module>, run: (ops: Module) => Result | Promise<Result>,
): Promise<Result> {
  const target = _configTarget();
  const documentContext = connectDocumentContext();
  const editTargetVersion = getEditTargetVersion();
  const editTarget = getActiveEditTarget();
  const documentKey = editTarget.documentKey ?? editTarget;
  const contextKey = (): string => JSON.stringify([
    _activeDocumentIdentity(), getConnectLease(),
    getConnectConfigRevisions(), _interfacesWrittenSeq, _bridgeConfigSeq,
    Object.entries(_store.getSnapshot().interfaceStatus).sort(([a], [b]) => a.localeCompare(b))
      .map(([id, status]) => [id, status.configRevision]),
  ]);
  const context = contextKey();
  const ops = await load();
  const currentEditTarget = getActiveEditTarget();
  if (!_isConfigTarget(target) || documentContext !== connectDocumentContext()
    || editTargetVersion !== getEditTargetVersion()
    || documentKey !== (currentEditTarget.documentKey ?? currentEditTarget)
    || context !== contextKey()) {
    const error = Object.assign(new Error('CONNECT target, document, configuration or lease changed while loading. Please retry.'),
      { name: 'ConnectConfigWriteRefusedError' });
    _reportLazyOpError(error);
    throw error;
  }
  return run(ops);
}
function _reportLazyOpError(error: unknown): void {
  _store.set({ errorMessage: error instanceof Error ? error.message : String(error), errorKind: undefined });
}

/** Synchronous event handlers keep returning the operation's Promise. */
export function applySignalBinding(request: SignalBindingRequest): Promise<SignalBindingOutcome> {
  const binding = { ...request };
  return withOpContext(() => import('./connect-signal-ops'), ops => ops.applySignalBinding(binding));
}
let _lazyInterfaceTypes: Promise<void> | null = null;
let _lazyBridges: Promise<void> | null = null;
export function ensureInterfaceTypes(): Promise<void> {
  if (_lazyInterfaceTypes) return _lazyInterfaceTypes;
  if (_connectOpsHooks) return _connectOpsHooks.ensureInterfaceTypes();
  if (_store.getSnapshot().state !== 'connected' || _store.getSnapshot().availableTypes !== null
    || _interfaceTypesUnsupported) return Promise.resolve();
  const target = _configTarget();
  const request = import('./connect-config-ops').then(ops => {
    if (_isConfigTarget(target)) return ops.ensureInterfaceTypes();
  }).finally(() => { if (_lazyInterfaceTypes === request) _lazyInterfaceTypes = null; });
  return _lazyInterfaceTypes = request;
}
export function reloadConnectBridges(): Promise<void> {
  if (_lazyBridges) return _lazyBridges;
  if (_connectOpsHooks) return _connectOpsHooks.reloadConnectBridges();
  const target = _configTarget();
  const request = import('./connect-config-ops').then(ops => {
    if (_isConfigTarget(target)) return ops.reloadConnectBridges();
  }).finally(() => { if (_lazyBridges === request) _lazyBridges = null; });
  return _lazyBridges = request;
}

/** Disconnect from CONNECT server. */
export function gatewaySupportsNvl(snapshot = getConnectSnapshot()): boolean {
  return snapshot.availableTypes?.some(t => t.type === 'Udp' && t.preset === 'CODESYS-NVL') === true;
}

export function disconnectFromServer(): void {
  _statusFailCount = 0;
  _setAutoConnectOptOut(true);
  clearLicenseStatus();
  // The "no such route" latch belongs to a gateway, not to the session: the next
  // connect may be to an updated one, and it deserves to be asked again.
  _activeDocumentUnsupported = false;
  clearActiveDocumentState();
  _scoped = null;
  _fileSync?.unlinkConnectFile();
  // Nothing a poll started before the Disconnect may write back afterwards —
  // it would resurrect an interface map for a gateway the user just left.
  _statusGeneration++;
  clearConnectBridges();
  _resetConfigRefresh();
  resetConnectPerformance();
  _store.set({
    state: 'disconnected',
    errorMessage: '',
    errorKind: undefined,
    serverVersion: '',
    serverBuild: '',
    serverBuildDate: '',
    gatewayUnreachable: false,
    lastStatusUpdate: 0,
    interfaces: [],
    interfaceStatus: {},
    activeProfile: null,
    activeProfileModel: null,
    availableTypes: null,
    activeInterfaceId: null,
    discoveredSignals: [],
    browseCache: undefined,
    discoverySparkplug: undefined,
    discoveryNotes: undefined,
    discoveryLoading: false,
    updateSupported: false,
    updateReason: null,
    revealSupported: false,
    mappingConversion: false,
    autoMapReport: null,
    autoMapBusy: false,
    reconcileReports: {},
    logOpen: false,
    editInterfaceId: null,
    optionsRequest: null,
  });
}

/** Consecutive network-level /status failures before the gateway counts as unreachable. */
export const STATUS_FAIL_THRESHOLD = 3;
let _statusFailCount = 0;

/**
 * Generation of the gateway target. Bumped whenever the target moves (URL change,
 * disconnect), so a `/status` answer that was in flight across the change writes
 * nothing: it describes a gateway nobody is looking at anymore (plan-562 §9.5).
 */
let _statusGeneration = 0;

/** A `/status` interface row as the gateway serialises it (plan-562 additive fields). */
export interface StatusInterfaceRow {
  id: string;
  status: string;
  error?: string | null;
  details?: unknown;
  signalIssues?: ConnectSignalIssue[] | null;
  configRevision?: string | null;
  writesBlockedByGate?: number | null;
  blockedSignals?: string[] | null;
  readHealth?: Partial<ConnectReadHealth> | null;
  writeHealth?: ConnectWriteHealth | null;
}

/** A positive integer field, or undefined for `null` / absent / unusable. */
function _statusCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Read health of one interface row, or `undefined`.
 *
 * `null`, an absent field and a body that is not an object all mean the same
 * thing — this worker reports no read health — and the no-data notice must stay
 * silent for all three. A present object is read defensively: every counter
 * falls back to 0 so a partially filled body cannot make the watch compare
 * `undefined` against a threshold.
 */
function _parseReadHealth(value: unknown): ConnectReadHealth | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Partial<ConnectReadHealth>;
  return {
    boundReadTags: _statusCount(raw.boundReadTags) ?? 0,
    tagsWithValidValue: _statusCount(raw.tagsWithValidValue) ?? 0,
    progress: _statusCount(raw.progress) ?? 0,
    workerGeneration: _statusCount(raw.workerGeneration) ?? 0,
    progressIsPeriodic: raw.progressIsPeriodic === true,
  };
}

/**
 * Map one `/status` interface row onto {@link ConnectInterfaceStatus}.
 *
 * Exported for the parser tests: every plan-562 field arrives as JSON `null`
 * until it carries information (the `/status` projection is a single anonymous
 * type, so it cannot omit members), and `null`, `undefined` and "field absent"
 * must all read as `undefined` here — otherwise the overlay would trigger on a
 * gateway that never blocked a single write.
 */
export function parseInterfaceStatusRow(row: StatusInterfaceRow): ConnectInterfaceStatus {
  const blockedSignals = Array.isArray(row.blockedSignals) && row.blockedSignals.length
    ? row.blockedSignals
    : undefined;
  return {
    status: row.status,
    error: row.error ? humanizeConnectError(row.error) : undefined,
    details: row.details ?? undefined,
    signalIssues: row.signalIssues?.length ? row.signalIssues : undefined,
    configRevision: typeof row.configRevision === 'string' && row.configRevision
      ? row.configRevision
      : undefined,
    writesBlockedByGate: _statusCount(row.writesBlockedByGate),
    blockedSignals,
    readHealth: _parseReadHealth(row.readHealth),
    writeHealth: row.writeHealth ?? undefined,
  };
}

/** Open or close the CONNECT log window (plan-562 F11). */
export function setConnectLogOpen(open: boolean): void {
  _store.set({ logOpen: open });
}

/** Like the log entry point, settings can be requested before the panel mounts. */
export function requestConnectPanelSection(section: 'license' | 'register' = 'license', activate?: boolean): void | Promise<void> {
  if (needsTermsForAction()) return requireTermsForAction('Open CONNECT registration').then(ok => {
    if (ok) requestConnectPanelSection(section, activate);
  });
  _store.set({ optionsRequest: { section, request: (_store.getSnapshot().optionsRequest?.request ?? 0) + 1, activate } });
}
export const requestConnectLicenseOptions = requestConnectPanelSection;
export function clearConnectOptionsRequest(): void {
  _store.set({ optionsRequest: null });
}

/**
 * Ask the CONNECT panel to open the Edit dialog of one interface — the way back
 * from a "Read only" decision and from a gateway without the gate endpoint.
 * Pass `null` to clear the request (the panel does that once it has acted).
 */
export function requestConnectInterfaceEdit(id: string | null): void {
  _store.set({ editInterfaceId: id });
}

function _isProviders(v: unknown): v is { embedding: string; rerank: string; chat: string } {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return typeof o.embedding === 'string' && typeof o.rerank === 'string' && typeof o.chat === 'string';
}

function _chatProviders(v: unknown): RagChatProvider[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const providers: RagChatProvider[] = [];
  for (const item of v) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const provider = item as Record<string, unknown>;
    if (typeof provider.name !== 'string' || typeof provider.status !== 'string') continue;
    providers.push({
      name: provider.name,
      status: provider.status,
      ...(typeof provider.detail === 'string' ? { detail: provider.detail } : {}),
    });
  }
  return providers;
}

/**
 * Map a `GET /diagnose/status` response into a {@link RagStatus} (plan-284). Legacy detection:
 * an HTTP 404 OR a non-JSON body (CONNECT answers unknown routes with a 200 text/html SPA fallback)
 * both mean "old gateway without the endpoint" → `{ supported: false }`, which reads distinctly from
 * a gateway that merely has the feature disabled (`supported: true, enabled: false`). Exported so the
 * mapping is unit-testable without a live server.
 */
export function mapDiagnoseStatus(
  status: number,
  json: unknown,
  contentType: string | null = 'application/json',
): RagStatus {
  if (status === 404) return { supported: false };
  if (!contentType || !contentType.includes('application/json')) return { supported: false };
  const d = json as Record<string, unknown> | null;
  if (!d || typeof d !== 'object' || d.supported !== true) return { supported: false };
  return {
    supported: true,
    enabled: d.enabled === true,
    indexState: (typeof d.indexState === 'string' ? d.indexState : 'uninitialized') as RagIndexState,
    rerankState: (typeof d.rerankState === 'string' ? d.rerankState : 'disabled') as RagRerankState,
    providers: _isProviders(d.providers) ? d.providers : undefined,
    chatProviders: _chatProviders(d.chatProviders),
    chatTimeoutSeconds: typeof d.chatTimeoutSeconds === 'number'
      && Number.isFinite(d.chatTimeoutSeconds) && d.chatTimeoutSeconds > 0
      ? d.chatTimeoutSeconds
      : undefined,
    model: typeof d.model === 'string' ? d.model : undefined,
    embeddingModel: typeof d.embeddingModel === 'string' ? d.embeddingModel : undefined,
    docs: typeof d.docs === 'number' ? d.docs : undefined,
    chunks: typeof d.chunks === 'number' ? d.chunks : undefined,
    dim: typeof d.dim === 'number' ? d.dim : undefined,
    apiKeyConfigured: typeof d.apiKeyConfigured === 'boolean' ? d.apiKeyConfigured : undefined,
    lastSuccessfulSyncUtc: typeof d.lastSuccessfulSyncUtc === 'string' ? d.lastSuccessfulSyncUtc : null,
    lastSyncError: typeof d.lastSyncError === 'string' ? d.lastSyncError : null,
  };
}

/** Lowercase, hyphenated slug used to build a human-readable default interface id (e.g. "twincat-1"). */
function _typeSlug(type: ConnectInterfaceType): string {
  switch (type) {
    case 'MQTT': return 'mqtt';
    case 'OpcUa': return 'opcua';
    case 'S7': return 's7';
    case 'TwinCat': return 'twincat';
    case 'Modbus': return 'modbus';
    case 'ModbusServer': return 'modbus-server';
    case 'EthernetIp': return 'ethernetip';
    case 'CtrlX': return 'ctrlx';
    case 'CtrlXDataLayer': return 'ctrlx-datalayer';
    case 'Ros': return 'ros';
    case 'Keba': return 'keba';
    case 'Festo': return 'festo';
    case 'Fanuc': return 'fanuc';
    case 'Yaskawa': return 'yaskawa';
    case 'Staubli': return 'staubli';
    case 'Denso': return 'denso';
    case 'Kuka': return 'kuka';
    case 'KukaRsi': return 'kuka-rsi';
    case 'UniversalRobots': return 'ur';
    case 'IgusRebel': return 'igus-rebel';
    case 'Mitsubishi': return 'mitsubishi';
    case 'Udp': return 'udp';
    case 'DTrack': return 'dtrack';
    case 'NatNet': return 'natnet';
    case 'WebSocketRealtime': return 'websocket-realtime';
    case 'WinmodY200': return 'winmod-y200';
    case 'RoboDk': return 'robodk';
    case 'WandelbotsNova': return 'nova';
    case 'AbbRobotStudio': return 'abb-robotstudio';
    case 'PlcSimAdvanced': return 'plcsim-advanced';
    case 'Pvi': return 'pvi';
    default: return 'iface';
  }
}

/**
 * Next free human-readable id for a new interface of `type` (e.g. "twincat-1", "twincat-2", ...).
 * A vendor preset names the id after itself ("sew-1"), not after its worker type.
 */
export function nextInterfaceId(type: ConnectInterfaceType, preset?: string): string {
  const slug = preset ? preset.toLowerCase().replace(/[^a-z0-9]+/g, '-') : _typeSlug(type);
  const existing = new Set(_store.getSnapshot().interfaces.map(i => i.id));
  let n = 1;
  while (existing.has(`${slug}-${n}`)) n++;
  return `${slug}-${n}`;
}

/**
 * The `interface.patch` body for `patch` on `existing`: only the fields whose value differs from the
 * snapshot (JSON comparison), never `id`, never an `undefined`. An interface the snapshot does not
 * know gets the whole patch. An empty result is a valid patch — the gateway answers `unchanged`.
 */
export function interfacePatchOf(
  existing: ConnectInterface | undefined,
  patch: Partial<ConnectInterface>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'id' || value === undefined) continue;
    if (existing && JSON.stringify(existing[key]) === JSON.stringify(value)) continue;
    out[key] = value;
  }
  return out;
}

/** Set the active interface for the signal browser. */
export function setActiveInterface(id: string | null): void {
  _store.set({
    activeInterfaceId: id,
    discoveredSignals: [],
    discoveryNotes: undefined,
    discoverySparkplug: undefined,
    discoveryLoading: false,
  });
}

/**
 * The browser's view of one discovered signal (plan-2025 F8).
 *
 * A current gateway sends `symbolKey` and `protocolAddress`; those win. The legacy fields are only
 * the fallback for an older CONNECT, where `browsePath || name` was the address the browser wrote —
 * wrong for OPC UA (a display path), which is exactly why the contract exists.
 */
export function mapDiscoveredSignal(s: WireDiscoveredSignal): DiscoveredSignal {
  const current = typeof s.protocolAddress === 'string';
  const legacyAddress = s.browsePath || s.name || '';
  const addr = current ? s.protocolAddress as string : legacyAddress;
  const dir: DiscoveredSignal['direction'] =
    s.direction === 'input' || s.direction === 'output' ? s.direction : 'unknown';
  return {
    protocolAddress: addr,
    symbolKey: typeof s.symbolKey === 'string' ? s.symbolKey : '',
    ...(typeof s.suggestedName === 'string' ? { suggestedName: s.symbolKey ? s.suggestedName : '' } : {}),
    ...(typeof s.comment === 'string' ? { comment: s.comment } : {}),
    contract: current && typeof s.symbolKey === 'string' ? 'current' : 'legacy',
    displayName: s.displayName || s.name || addr,
    dataType: s.dataType || '',
    direction: dir,
    browsePath: s.browsePath || legacyAddress,
    // plan-2595 R1-7: the topic container rides along so the bind lands in it.
    ...(typeof s.topic === 'string' && s.topic ? { topic: s.topic } : {}),
    currentValue: s.currentValue,
    selected: false,
  };
}

/** Pre-P1 gateways only. Current proposals are already exact symbols. */
export function discoveredSignalName(displayName: string): string {
  return displayName.replace(/[^a-zA-Z0-9_]/g, '_');
}

/**
 * True when a data type carries text: the CONNECT value kind `Text` and the PLC text types
 * `STRING` / `WSTRING` (also with a declared length, `STRING[80]`), case-insensitive. A discovered
 * or edited signal with such a type binds as `PLC…Text` — never as a number (plan-552 Phase 7).
 */
export function isTextDataType(dataType: string | null | undefined): boolean {
  return dataTypeKind(dataType) === 'Text';
}

/**
 * Wire type a discovered signal binds as.
 *
 * When the loaded model has a signal of the same name, its wire type is binding — direction AND
 * value kind (Thomas 2026-11-05): an OPC UA browse cannot tell which side writes a read/write node,
 * the model can. Otherwise: direction from the browse (`unknown` → PLCOutput), value kind from the
 * data type through the shared table ({@link dataTypeKind}: IEC, OPC UA `Boolean`/`Int16`/`Double`,
 * CONNECT kinds), text types → `Text`, an unknown name → `Float` as before.
 */
export function discoveredSignalWireType(
  direction: DiscoveredSignal['direction'],
  dataType: string,
  modelType?: string | null,
): string {
  if (modelType) return modelType;
  const kind = isTextDataType(dataType) ? 'Text' : dataTypeKind(dataType) ?? 'Float';
  return `PLC${direction === 'input' ? 'Input' : 'Output'}${kind}`;
}

/** Model signal types by name — the exact runtime name first, then the asset-local one. */
export function modelTypeIndex(modelSignals: readonly ModelPlcSignal[]): Map<string, string> {
  const byName = new Map<string, string>();
  for (const s of modelSignals) if (s.localName && !byName.has(s.localName)) byName.set(s.localName, s.type);
  for (const s of modelSignals) if (s.name) byName.set(s.name, s.type);
  return byName;
}

// ── Manual Signal Editing ────────────────────────────────────────────────
//
// Signals are part of the interface object; CONNECT has no dedicated signal CRUD endpoint.
// All three actions therefore merge the interface's `signals` array and write through
// `updateInterface` → `PUT /config/interfaces/{id}` — the same path discovery-bind and the
// tag-table import use, so the collision check (409), atomic config save and worker hot-reload
// apply identically. A renamed/deleted signal's old store entry is pruned gateway-side on reload.

/**
 * plan-589: the CONTAINER the write goes into.
 *
 * An interface has more than one signal list — the flat `signals` array and, for MQTT, one per
 * topic. Every write below takes the container as an optional trailing `topic`, so the three
 * existing call sites (which all mean the flat list) keep working unchanged while the inspector's
 * PLC binding and the signal dialog can address a topic's own list.
 *
 * Single-signal operations only, on purpose: an atomic multi-signal / multi-interface write is
 * plan-590. Each of these is one `PUT /config/interfaces/{id}`, with CONNECT's own 409 name-collision
 * check, atomic save and worker hot-reload.
 */
export function _ifaceOrThrow(interfaceId: string): ConnectInterface {
  const iface = _store.getSnapshot().interfaces.find(i => i.id === interfaceId);
  if (!iface) throw new Error(`Interface '${interfaceId}' not found`);
  return iface;
}

/**
 * The `updateInterface` patch that applies `edit` to the container named by `topic`.
 *
 * A patch for a topic container must carry the WHOLE `topics` array — CONNECT replaces the field,
 * so a patch with one topic in it would delete the others.
 */
export function _signalContainerPatch(
  iface: ConnectInterface,
  topic: string | undefined,
  edit: (signals: ConnectInterfaceSignal[]) => ConnectInterfaceSignal[],
): Partial<ConnectInterface> {
  if (topic === undefined) return { signals: edit([...(iface.signals ?? [])]) };
  const topics = iface.topics ?? [];
  if (!topics.some(t => t.topic === topic)) {
    throw new Error(`Interface '${iface.id}' has no topic '${topic}'`);
  }
  return {
    topics: topics.map(t => (t.topic === topic ? { ...t, signals: edit([...(t.signals ?? [])]) } : t)),
  };
}

/**
 * The `signal.upsert` that makes the stored entry EQUAL to `signal` (plan-2025 F10, patch semantics
 * §3): every editable field is sent explicitly — the address with `overwrite`, an absent data type /
 * comment as `""` (clear) — and the OPC UA acquisition fields only when the signal carries them, so
 * an editor that does not know them can never reset them to the gateway default.
 */
export function signalUpsertOp(interfaceId: string, signal: ConnectInterfaceSignal, topic?: string): ConnectConfigOp {
  return {
    op: 'signal.upsert',
    interfaceId,
    ...(topic !== undefined ? { topic } : {}),
    name: signal.name,
    type: signal.type,
    protocolAddress: signal.protocolAddress ?? '',
    addressMode: 'overwrite',
    dataType: signal.dataType ?? '',
    comment: signal.comment ?? '',
    record: !!signal.record,
    ...(typeof signal.subscribeValue === 'boolean' ? { subscribeValue: signal.subscribeValue } : {}),
    ...(typeof signal.pollValue === 'boolean' ? { pollValue: signal.pollValue } : {}),
    ...(typeof signal.pollCycleMs === 'number' ? { pollCycleMs: signal.pollCycleMs } : {}),
  };
}

/** The signal named `name` in the container `topic` of `iface`, or null. */
export function findSignalInContainer(
  iface: ConnectInterface,
  name: string,
  topic?: string,
): ConnectInterfaceSignal | null {
  const list = topic === undefined
    ? iface.signals ?? []
    : (iface.topics ?? []).find(t => t.topic === topic)?.signals ?? [];
  return list.find(s => s.name === name) ?? null;
}

/**
 * Said once wherever a PLC binding cannot be written: addresses live in CONNECT and nowhere else,
 * so without a connection there is no place to put one. Lives here, not in the inspector component,
 * so the command implementation can refuse with the same sentence the UI shows.
 */
export const PLC_BINDING_NEEDS_CONNECT =
  'Connect to realvirtual CONNECT to bind this signal — PLC addresses live in the gateway, not in the model.';

export function _newOperationId(): string {
  return randomUuid();
}

/** The rename answer's store revision, when the gateway sends one (SOL R2-3). */
export function _renameStoreRevision(result: ConnectSignalRenameResult): ConnectConfigRevision | null {
  return typeof result.storeRevision === 'number' && typeof result.instance === 'string' && result.instance
    ? { revision: result.storeRevision, instance: result.instance }
    : null;
}

export type RenameStep =
  | { kind: 'committed'; progress: SignalRenameProgress }
  | { kind: 'unsupported' }
  | { kind: 'unconfirmed'; progress: SignalRenameProgress }
  | { kind: 'unverified' };

export function _renameRefusal(outcome: ConnectSignalRenameOutcome, to: string): string {
  switch (outcome.kind) {
    case 'name-collision': return `Cannot rename: a signal named '${to}' already exists${outcome.detail ? ` (${outcome.detail})` : ''}.`;
    case 'validation': return `Cannot rename: ${outcome.detail}`;
    case 'revision-mismatch': return 'Cannot rename: the configuration changed meanwhile — try again.';
    case 'error': return `Rename failed: ${outcome.message}`;
    default: return 'Rename failed.';
  }
}

/** The base a preview computed now would have. */
export function getConnectConfigPlanBase(): ConnectConfigPlanBase {
  const target = _configTarget();
  return { revision: _interfacesRevision, baseUrl: target.baseUrl, epoch: target.epoch };
}

/** Is a preview's base still the shown configuration of the connected gateway? */
export function isConnectConfigPlanCurrent(base: ConnectConfigPlanBase | null | undefined): boolean {
  if (!base || !base.revision) return false;
  const now = getConnectConfigPlanBase();
  return now.baseUrl === base.baseUrl && now.epoch === base.epoch && !!now.revision
    && now.revision.revision === base.revision.revision && now.revision.instance === base.revision.instance;
}

/** Validation concurrency of the table import's per-row address check. */
export const ADDRESS_VALIDATE_CONCURRENCY = 6;

/** Build one CONNECT signal config entry from a parsed tag and its (already resolved) wire type. */
function _tagToSignalConfig(t: S7Tag, type: string): ConnectInterfaceSignal {
  return {
    protocolAddress: t.address,
    name: t.name,
    type,
    dataType: t.dataType,
    ...(t.comment ? { comment: t.comment } : {}),
    record: false,
  };
}

/** Convert parsed S7 tags into CONNECT signal config entries (wire type derived from area). */
export function _tagsToSignals(tags: S7Tag[]): ConnectInterfaceSignal[] {
  return tags.map(t => _tagToSignalConfig(t, deriveWireType(t.dataType, t.area)));
}

// ── PLC Auto-Map (plan-545) ──────────────────────────────────────────────────
//
// Model PLC signals → S7 / PLCSIM Advanced interface signals. The matching is the pure
// `rv-plc-automap` module; these actions only gather the PLC side (the interface's own
// signals, plus a PLCSIM browse through `startDiscovery`) and write through `updateInterface`
// (PUT /config/interfaces/{id}) — merge-only, `allowWebToPlc` untouched.

/** Last PLCSIM browse per interface, so the re-check after an Apply needs no second browse. */
export const _autoMapDiscovery = new Map<string, DiscoveredPlcTag[]>();

/** The auto-map protocol of an interface type, or null when auto-map does not apply. */
export function autoMapProtocolOf(type: string): AutoMapProtocol | null {
  return type === 'S7' || type === 'PlcSimAdvanced' ? type : null;
}

/**
 * Where the UI offers "Adopt legacy addresses" (plan-2025 F10, R2-(d)): the S7 comment-prefix /
 * Unity-Metadata migration and the PLCSIM tag-name seed. Deliberately its own question, separate
 * from {@link autoMapProtocolOf} (the MCP auto-map tool) and from "Fill addresses from controller",
 * which is offered by capability (`supportsDiscovery`) for every browsable type.
 */
export function legacyAdoptProtocolOf(type: string): AutoMapProtocol | null {
  return type === 'S7' || type === 'PlcSimAdvanced' ? type : null;
}

export function _autoMapError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Forget the auto-map report (e.g. after a model change). */
export function clearAutoMapReport(): void {
  _store.set({ autoMapReport: null });
}

// ── Reconcile reports (plan-589 F6) ──────────────────────────────────────────
//
// Read-only. Nothing in here contacts the gateway and nothing in here writes a signal: the report
// is recomputed from the interface configuration the store already holds plus the model signals the
// caller collected. The one write path for addresses stays `applyAutoMap` above, reached only
// through the explicit "Adopt legacy addresses" action.

/**
 * Recompute the reconcile report for `interfaceIds` (default: every configured interface) and keep
 * it in `reconcileReports`.
 *
 * Reports of interfaces that no longer exist are dropped in the same pass — the map must never
 * answer for an interface the user deleted. Model-managed interfaces (FMI, provisioned FROM the
 * model by the FMU plugin) are skipped: their signal list IS the model, so a report about them
 * would only ever restate it.
 *
 * The result is the full, merged map — the same object the snapshot now carries.
 */
export function reconcileInterfaces(
  model: readonly ModelPlcSignal[],
  interfaceIds?: readonly string[],
): Record<string, ReconcileReport> {
  const snap = _store.getSnapshot();
  const wanted = interfaceIds ? new Set(interfaceIds) : null;
  const next: Record<string, ReconcileReport> = {};
  for (const iface of snap.interfaces) {
    if (isModelManagedInterfaceType(iface.type)) continue;
    if (wanted && !wanted.has(iface.id)) {
      // Not asked for, but still alive — keep what we had rather than dropping it.
      const previous = snap.reconcileReports?.[iface.id];
      if (previous) next[iface.id] = previous;
      continue;
    }
    next[iface.id] = reconcileSignals(model, iface, getSignalSchema(iface.type));
  }
  _store.set({ reconcileReports: next });
  return next;
}

/** The reconcile report of one interface, or null when none has been computed yet. */
export function getReconcileReport(interfaceId: string): ReconcileReport | null {
  return _store.getSnapshot().reconcileReports?.[interfaceId] ?? null;
}

/** Forget every reconcile report (model cleared, gateway gone). */
export function clearReconcileReports(): void {
  if (Object.keys(_store.getSnapshot().reconcileReports ?? {}).length === 0) return;
  _store.set({ reconcileReports: {} });
}

// ── Multi-Tab Tag Table Import ───────────────────────────────────────────────

/**
 * Convert one parsed topic's signals into CONNECT signal config entries. The wire
 * type is already final (direction + value kind), set in the parser so that
 * forceAllAsOutput takes effect at exactly one place.
 */
export function _topicSignalsToConfig(topic: ParsedTopic): ConnectInterfaceSignal[] {
  return topic.signals.map(s => _tagToSignalConfig(s, s.wireType));
}

/**
 * The ONE atomic batch of a Multi-Tab import (plan-2025 P7 review fix 5), with the same replacing
 * semantics as the old whole-interface PUT: afterwards the interface is MQTT on `brokerUrl` and its
 * topics are EXACTLY the imported ones, in import order (a topic no longer in the workbook is gone,
 * nothing accumulates); every other interface field stays as CONNECT has it.
 *
 * - no such interface → `interface.add` (empty topics) + one `container.replace` per topic;
 * - existing interface → `interface.patch` of `type` / `brokerUrl` where they differ, `topics: []`
 *   when the existing topic list is not already the imported names in order, then one
 *   `container.replace` per topic (replace by name, or add).
 *
 * One topic per operation keeps every operation under CONNECT's per-op signal limit.
 */
export function multiTabImportOps(
  existing: ConnectInterface | undefined,
  interfaceId: string,
  brokerUrl: string,
  topics: readonly ConnectMqttTopic[],
): ConnectConfigOp[] {
  const ops: ConnectConfigOp[] = [];
  if (!existing) {
    ops.push({ op: 'interface.add', interface: { id: interfaceId, type: 'MQTT', enabled: true, brokerUrl, topics: [] } });
  } else {
    const patch: Record<string, unknown> = {};
    if (existing.type !== 'MQTT') patch.type = 'MQTT';
    if (existing['brokerUrl'] !== brokerUrl) patch.brokerUrl = brokerUrl;
    const before = (existing.topics ?? []).map(t => t.topic);
    const after = topics.map(t => t.topic);
    const sameOrder = before.length === after.length && before.every((t, i) => t === after[i]);
    if (!sameOrder && before.length > 0) patch.topics = [];
    if (Object.keys(patch).length > 0) ops.push({ op: 'interface.patch', interfaceId, patch });
  }
  for (const topicConfig of topics) ops.push({ op: 'container.replace', interfaceId, topicConfig });
  return ops;
}

/**
 * The mirror.* ops that turn `current` (the shown list) into `next` (plan-2025 F7/F10). Rules are
 * addressed by id; a rule without one is new. Null when `current` is unknown or a shown rule has no
 * id (an older gateway) — then only the whole-list PUT can say what is meant.
 */
export function mirrorOpsFor(
  current: readonly ConnectMirrorRule[] | null,
  next: readonly ConnectMirrorRule[],
): ConnectConfigOp[] | null {
  if (!current || current.some(m => !m.id)) return null;
  const nextIds = new Set(next.map(m => m.id).filter((id): id is string => !!id));
  const byId = new Map(current.map(m => [m.id!, m]));
  const ops: ConnectConfigOp[] = [];
  for (const m of current) if (!nextIds.has(m.id!)) ops.push({ op: 'mirror.remove', id: m.id });
  for (const m of next) {
    if (m.id && !byId.has(m.id)) return null; // an id this tab never saw: not a diff it can make
    const before = m.id ? byId.get(m.id) : undefined;
    if (before && JSON.stringify(before) === JSON.stringify(m)) continue;
    ops.push({ op: 'mirror.upsert', mirror: { ...m, id: m.id ?? '' } });
  }
  return ops;
}

/** The mapping.* ops that turn `current` into `next`, keyed by (sourceSignal, destSignal). Null when `current` is unknown. */
export function mappingOpsFor(
  current: readonly ConnectSignalMapping[] | null,
  next: readonly ConnectSignalMapping[],
): ConnectConfigOp[] | null {
  if (!current) return null;
  const key = (m: ConnectSignalMapping) => `${m.sourceSignal}\u0000${m.destSignal}`;
  const before = new Map(current.map(m => [key(m), m]));
  const nextKeys = new Set(next.map(key));
  const ops: ConnectConfigOp[] = [];
  for (const m of current) {
    if (!nextKeys.has(key(m))) ops.push({ op: 'mapping.remove', sourceSignal: m.sourceSignal, destSignal: m.destSignal });
  }
  for (const m of next) {
    const prev = before.get(key(m));
    if (prev && JSON.stringify(prev) === JSON.stringify(m)) continue;
    ops.push({ op: 'mapping.upsert', mapping: { ...m } });
  }
  return ops;
}

const BRIDGES_EMPTY: ConnectBridgesState = { mirrors: null, mappings: null, supported: false, loaded: false, revealKey: null };
let _bridges: ConnectBridgesState = BRIDGES_EMPTY;
const _bridgeListeners = new Set<() => void>();
let _bridgesInFlight: Promise<void> | null = null;
let _bridgesGeneration = 0;

function _setBridges(patch: Partial<ConnectBridgesState>): void {
  _bridges = { ..._bridges, ...patch };
  for (const cb of [..._bridgeListeners]) {
    try { cb(); } catch (e) { console.warn('[connect-store] bridge listener failed:', e); }
  }
}

/** Current bridge cache (stable identity between changes). */
export function getConnectBridges(): ConnectBridgesState {
  return _bridges;
}

/** Subscribe to bridge cache changes; returns the unsubscribe. */
export function subscribeConnectBridges(cb: () => void): () => void {
  _bridgeListeners.add(cb);
  return () => { _bridgeListeners.delete(cb); };
}

/** Drop the cache (disconnect / reset). A load still in flight is ignored when it lands. */
export function clearConnectBridges(): void {
  _bridgesGeneration++;
  _bridgesInFlight = null;
  if (_bridges !== BRIDGES_EMPTY) _setBridges(BRIDGES_EMPTY);
}

/** Ask the CONNECT panel to show one bridge row (`mapping:<i>` / `mirror:<i>`); `null` clears the request. */
export function requestConnectBridgeReveal(key: string | null): void {
  if (_bridges.revealKey !== key) _setBridges({ revealKey: key });
}

/** A viewer-side config demand: the newest push not yet applied. */
interface ConfigDemand { instance: string; revision: number }

/** The bridge part of a load as it would land in the cache (`supported: false` = endpoints 404). */
interface BridgesPart { mirrors: ConnectMirrorRule[] | null; mappings: ConnectSignalMapping[] | null; supported: boolean }

/** One loaded snapshot. A `null` part was not loaded (interfaces endpoint 404) or is superseded. */
export interface LoadedConfig {
  /** Sequence number drawn when the load started. */
  seq: number;
  interfaces: ConnectInterface[] | null;
  bridges: BridgesPart | null;
  /** plan-2025 F1: store revision of each part (absent on an older gateway). */
  interfacesRevision?: ConnectConfigRevision | null;
  bridgesRevision?: ConnectConfigRevision | null;
}

const CONFIG_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 5000];
let _configRetryDelays: readonly number[] = CONFIG_RETRY_DELAYS_MS;
let _configInstance: string | null = null;
let _configApplied = -1;
let _configWanted: ConfigDemand | null = null;
let _configForce = false;
/** Target generation: bumped on reset, disconnect and every gateway URL change. */
let _configEpoch = 0;
/** Epoch of the refresh loop that is running, -1 when none; a loop of an older epoch never blocks. */
let _configRunningEpoch = -1;
let _configAbort: AbortController | null = null;
let _configRetryTimer: ReturnType<typeof setTimeout> | null = null;
let _configRetryWake: (() => void) | null = null;
let _configRefreshCount = 0;
/** Writer sequence shared by every writer of the interface and bridge caches. */
let _configSeq = 0;
let _interfacesWrittenSeq = 0;
let _interfacesLoaded = false;
export function hasLoadedConnectInterfaces(): boolean { return _interfacesLoaded; }
let _bridgesWrittenSeq = 0;
/** A failed probe still orders cache loads, but cannot invalidate a pending write if no bridge data existed. */
let _bridgeConfigSeq = 0;

/** The older of two revisions of the same instance; null when either is missing or they differ in instance. */
export function _olderRevision(a: ConnectConfigRevision | undefined, b: ConnectConfigRevision | undefined): ConnectConfigRevision | null {
  if (!a || !b || a.instance !== b.instance) return null;
  return a.revision <= b.revision ? a : b;
}

export function _mergeDemand(a: ConfigDemand | null, b: ConfigDemand | null): ConfigDemand | null {
  if (!a) return b;
  if (!b) return a;
  if (a.instance !== b.instance) return b;
  return a.revision >= b.revision ? a : b;
}

/** Number of refresh rounds that ended in a successful apply (observable for tests and diagnosis). */
export function getConnectConfigRefreshCount(): number { return _configRefreshCount; }
/** Last revision applied from a push (-1 when none). */
export function getConnectConfigAppliedRevision(): number { return _configApplied; }

/**
 * Handle a `config` push frame. Returns whether it opened a refresh; same-or-older revisions of the
 * known instance, malformed frames and pushes while not connected are ignored.
 */
export function handleConnectConfigPush(msg: { instance?: unknown; revision?: unknown }): boolean {
  if (typeof msg.instance !== 'string' || typeof msg.revision !== 'number' || !Number.isFinite(msg.revision)) return false;
  if (msg.instance === _configInstance && msg.revision <= _configApplied) return false;
  if (_store.getSnapshot().state !== 'connected') return false;
  _interfacesLoaded = false;
  _configWanted = _mergeDemand(_configWanted, { instance: msg.instance, revision: msg.revision });
  _kickConfigRefresh();
  return true;
}

/** Reload interfaces + bridges once, regardless of revisions (used after a bridge channel reconnect). */
export function requestConnectConfigRefresh(): void {
  if (_store.getSnapshot().state !== 'connected') return;
  _interfacesLoaded = false;
  _configForce = true;
  _kickConfigRefresh();
}

export function _kickConfigRefresh(): void {
  // The loop of THIS target re-checks the demand when its round ends; a loop of an older target
  // (aborted by a reset) never blocks a new one.
  if (_configRunningEpoch === _configEpoch) return;
  void _runConfigRefresh();
}

/** Wait `ms`, cancellable by a reset (which resolves the wait at once). */
export function _configRetryWait(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    _configRetryWake = resolve;
    _configRetryTimer = setTimeout(() => {
      _configRetryTimer = null;
      _configRetryWake = null;
      resolve();
    }, ms);
  });
}

/**
 * Offer one loaded snapshot to the caches. Parts a later-started writer already wrote are dropped;
 * returns false when that happened (the snapshot is older than the cache). While an edit is open the
 * snapshot is held instead of written (F3) - always the NEWEST one, and a snapshot equal to the
 * cache drops a held one together with its notice.
 */
export function _offerLoadedConfig(config: LoadedConfig): boolean {
  const fresh: LoadedConfig = {
    seq: config.seq,
    interfaces: config.interfaces && config.seq > _interfacesWrittenSeq ? config.interfaces : null,
    bridges: config.bridges && config.seq > _bridgesWrittenSeq ? config.bridges : null,
    interfacesRevision: config.interfacesRevision ?? null,
    bridgesRevision: config.bridgesRevision ?? null,
  };
  const complete = (fresh.interfaces !== null) === (config.interfaces !== null)
    && (fresh.bridges !== null) === (config.bridges !== null);
  if (_configEditHolds > 0) {
    if (_configChangesCurrent(fresh)) {
      _configHeld = fresh;
      if (!_configNotice.pending) _setConfigNotice({ pending: true });
    } else {
      _clearHeldConfig();
    }
    return complete;
  }
  _writeLoadedConfig(fresh);
  return complete;
}

/** Write the parts of a snapshot that are still newer than the cache; unchanged parts publish nothing. */
function _writeLoadedConfig(config: LoadedConfig): void {
  if (config.interfaces) _commitInterfaces(config.seq, config.interfaces, config.interfacesRevision ?? null);
  if (config.bridges) _commitBridges(config.seq, config.bridges, config.bridgesRevision ?? null);
}

function _sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Interfaces written by a load that started at `seq`; ignored when a later-started writer was faster. */
export function _commitInterfaces(seq: number, interfaces: ConnectInterface[], revision: ConnectConfigRevision | null = null): boolean {
  if (seq <= _interfacesWrittenSeq) return false;
  _interfacesWrittenSeq = seq;
  _interfacesRevision = revision;
  _interfacesLoaded = true;
  const context = connectMetadataContext();
  const first = _acceptedInterfaceContext !== context;
  _acceptedInterfaceContext = context;
  if (!_sameJson(interfaces, _store.getSnapshot().interfaces)) _store.set({ interfaces });
  else if (first) _store.notify(); // A confirmed empty list can replace a disconnected placeholder.
  _reconcileHeldConfig();
  return true;
}

/** Bridges written by a load that started at `seq`; ignored when a later-started writer was faster. */
export function _commitBridges(seq: number, part: BridgesPart, revision: ConnectConfigRevision | null = null): boolean {
  if (seq <= _bridgesWrittenSeq) return false;
  _bridgesWrittenSeq = seq;
  if (part.supported || _bridges.mirrors || _bridges.mappings) _bridgeConfigSeq = seq;
  _bridgesRevision = revision;
  if (!_bridgesEqual(part)) _setBridges({ ...part, loaded: true });
  _reconcileHeldConfig();
  return true;
}

/** A local mutation of the interface cache: newer than every load that started before it. */
export function _markInterfacesWritten(): void {
  _interfacesWrittenSeq = ++_configSeq;
  // The cache now holds a state no GET has stamped: the next write goes unconditional until a load.
  _interfacesRevision = null;
}

/** A local mutation of the bridge cache (PUT): newer than every load that started before it. */
export function _setBridgesLocal(patch: Partial<ConnectBridgesState>): void {
  _bridgesWrittenSeq = ++_configSeq;
  _bridgeConfigSeq = _bridgesWrittenSeq;
  _bridgesRevision = null;
  _setBridges(patch);
  _reconcileHeldConfig();
}

function _bridgesEqual(part: BridgesPart): boolean {
  return _bridges.loaded
    && _bridges.supported === part.supported
    && _sameJson(part.mirrors, _bridges.mirrors)
    && _sameJson(part.mappings, _bridges.mappings);
}

/** Would writing this snapshot change what the user sees? Support/loaded state counts (404 = change). */
function _configChangesCurrent(config: LoadedConfig): boolean {
  if (config.interfaces && !_sameJson(config.interfaces, _store.getSnapshot().interfaces)) return true;
  if (config.bridges && !_bridgesEqual(config.bridges)) return true;
  return false;
}

/** After any write: drop held parts a newer write has overtaken, and the hold itself once it changes nothing. */
function _reconcileHeldConfig(): void {
  const held = _configHeld;
  if (!held) return;
  const next: LoadedConfig = {
    seq: held.seq,
    interfaces: held.interfaces && held.seq > _interfacesWrittenSeq ? held.interfaces : null,
    bridges: held.bridges && held.seq > _bridgesWrittenSeq ? held.bridges : null,
    interfacesRevision: held.interfacesRevision ?? null,
    bridgesRevision: held.bridgesRevision ?? null,
  };
  if (!_configChangesCurrent(next)) { _clearHeldConfig(); return; }
  _configHeld = next;
}

function _clearHeldConfig(): void {
  _configHeld = null;
  if (_configNotice.pending) _setConfigNotice({ pending: false });
}

/** Forget every push/refresh state (disconnect, reset, new gateway): nothing in flight writes afterwards. */
function _resetConfigRefresh(): void {
  _acceptedInterfaceContext = undefined;
  _interfacesLoaded = false;
  _configEpoch++;
  _lazyInterfaceTypes = null;
  _lazyBridges = null;
  // A shared bridge load of the old target must not be handed to a caller of the new one.
  _bridgesInFlight = null;
  if (_configAbort) { _configAbort.abort(); _configAbort = null; }
  if (_configRetryTimer !== null) { clearTimeout(_configRetryTimer); _configRetryTimer = null; }
  const wake = _configRetryWake;
  _configRetryWake = null;
  wake?.();
  _configRefreshCount = 0;
  // plan-2025 F10: revisions and the write-core probe belong to ONE gateway target.
  _interfacesRevision = null;
  _bridgesRevision = null;
  _opsSupport = null;
  _configInstance = null;
  _configApplied = -1;
  _configWanted = null;
  _configForce = false;
  _clearHeldConfig();
}

let _acceptedInterfaceContext: string | undefined;
let _observedDocument: string | undefined;
function documentKey(): string {
  const { projectId, id } = _activeDocumentIdentity();
  return JSON.stringify([projectId, id]);
}
export function connectMetadataContext(): string {
  const lease = getConnectLease();
  return JSON.stringify([_store.getSnapshot().serverUrl, documentKey(), lease.leaseId, connectDocumentContext()]);
}
export const hasCurrentConnectInterfaces = (context: string) => _acceptedInterfaceContext === context;
function observeMetadataDocument(): void {
  const next = documentKey();
  const previous = _observedDocument;
  _observedDocument = next;
  if (previous === undefined || next === previous) return;
  _resetConfigRefresh(); // Also fence A → B → A and held responses.
  _store.notify();
  if (!usesDocumentLease()) requestConnectConfigRefresh();
}

/** Current target generation of the config caches (explicit loaders compare it before writing). */
export function _configTarget() {
  return { epoch: _configEpoch, baseUrl: _store.getSnapshot().serverUrl, documentContext: connectDocumentContext(),
    metadataContext: connectMetadataContext() };
}

export function _isConfigTarget(target: { epoch: number; baseUrl: string; documentContext?: number; metadataContext?: string }): boolean {
  return target.epoch === _configEpoch && target.baseUrl === _store.getSnapshot().serverUrl
    && (target.metadataContext === undefined || target.metadataContext === connectMetadataContext())
    && (!usesDocumentLease() || target.documentContext === connectDocumentContext());
}

// Open edits (plan-2024 F3): while a dialog or form is open, a push does not replace what the user
// sees under their hands. The loaded config is held; the panel shows "Configuration changed outside"
// with a Reload button, and the hold applies by itself when the last edit closes. Explicit loads
// (`fetchInterfaces()` / `reloadConnectBridges()`) are requested by the caller - often by the open
// dialog itself, which needs the fresh list - so they still write at once; a held part they overtake
// is dropped.
let _configEditHolds = 0;
let _configHeld: LoadedConfig | null = null;
let _configNotice: ConnectConfigNotice = { pending: false };
const _configNoticeListeners = new Set<() => void>();

function _setConfigNotice(next: ConnectConfigNotice): void {
  _configNotice = next;
  for (const cb of [..._configNoticeListeners]) {
    try { cb(); } catch (e) { console.warn('[connect-store] notice listener failed:', e); }
  }
}

export function getConnectConfigNotice(): ConnectConfigNotice { return _configNotice; }
export function subscribeConnectConfigNotice(cb: () => void): () => void {
  _configNoticeListeners.add(cb);
  return () => { _configNoticeListeners.delete(cb); };
}

/** Register an open edit; returns the release. Releasing the last hold applies a held config. */
export function holdConnectConfigEditing(): () => void {
  _configEditHolds++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    _configEditHolds = Math.max(0, _configEditHolds - 1);
    if (_configEditHolds === 0) applyHeldConnectConfig();
  };
}

/** Apply the config that arrived while an edit was open (the notice's Reload button). */
export function applyHeldConnectConfig(): void {
  const held = _configHeld;
  _configHeld = null;
  if (held) _writeLoadedConfig(held);
  if (_configNotice.pending) _setConfigNotice({ pending: false });
}

/** @internal Shorter retry delays for tests. */
export function _setConfigRetryDelaysForTest(delays: readonly number[] | null): void {
  _configRetryDelays = delays ?? CONFIG_RETRY_DELAYS_MS;
}

/**
 * The binding to show for a profile, in the order the reference model prefers it: the bound
 * documents first, then the connect file, then the deprecated model name — and nothing at all when
 * the profile is unbound.
 */
export function describeProfileBinding(profile: ConnectProfileInfo): string | null {
  if (profile.documents && profile.documents.length > 0) return profile.documents.join(', ');
  if (profile.connectRef) return profile.connectRef;
  return profile.model || null;
}

// ── Active document → live configuration (plan-725 §2.7) ───────────────

/**
 * True while the open project came from a folder CONNECT manages (plan-2394 E13). Such a project is
 * NOT integrated with CONNECT automatically: no registration as the active document
 * (`/project/active-document`) and no automatic push of a bound configuration. The live
 * socket can still lease the document for signal writes and explicit commands.
 */
export function isConnectSourcedProjectOpen(): boolean {
  return getProjectStore().getSnapshot?.()?.sourceKey?.startsWith('connect:') === true;
}

/** plan-2687 F2/E1, fix 1/5: start document of the attested tab open; check set by the lazy service boot only. */
let _serviceDocumentOpen: (() => boolean) | null = null;
export function setServiceDocumentCheck(check: (() => boolean) | null): void { _serviceDocumentOpen = check; }
export function isServiceDocumentOpen(): boolean { return _serviceDocumentOpen?.() === true; }

/** plan-2394 E13 (no automatic CONNECT integration of a CONNECT-folder project) minus plan-2687 E1. */
export function connectAutoIntegrationSuppressed(): boolean {
  return isConnectSourcedProjectOpen() && !isServiceDocumentOpen();
}

/** `POST /project/active-document` route, as one constant both halves read. */
export const ACTIVE_DOCUMENT_ROUTE = '/project/active-document';

/**
 * How long a burst of manifest writes has to come to rest before CONNECT is
 * told. Long enough that a drag, a rename or an adopt run is one call; short
 * enough that a hero drop feels immediate (plan-725 §2.7).
 */
export const ACTIVE_DOCUMENT_DEBOUNCE_MS = 400;

export const _activeDocStore = createStore<ConnectActiveDocumentState>({
  pending: null,
  confirming: false,
  mismatch: null,
  writeBackError: null,
});

export function subscribeActiveDocumentState(listener: () => void): () => void {
  return _activeDocStore.subscribe(listener);
}

export function getActiveDocumentState(): ConnectActiveDocumentState {
  return _activeDocStore.getSnapshot();
}

/** Dismiss whatever the card is currently reporting. */
export function clearActiveDocumentState(): void {
  _activeDocStore.set({ pending: null, confirming: false, mismatch: null, writeBackError: null });
}

/**
 * The identity of what is open — read synchronously, from the same two seams
 * the hero card reads (plan-725 §2.7). Null when nothing is open, which is a
 * legitimate call: it asks for the rescan without naming a document.
 */
export function _activeDocumentIdentity(): { projectId: string | null; id: string | null; path: string | null } {
  const snapshot = getProjectStore().getSnapshot();
  const projectId = snapshot.project?.id ?? null;
  const base = getOpenDocumentBase();
  if (!base || base.kind !== 'document') return { projectId, id: null, path: null };
  const doc = snapshot.documents.find(d => d.id === base.documentId)
    ?? (base.path ? snapshot.documents.find(d => d.path === base.path) : undefined);
  return {
    projectId,
    id: typeof doc?.id === 'string' && doc.id !== '' ? doc.id : base.documentId ?? null,
    path: doc?.path ?? base.path ?? null,
  };
}

/**
 * True once this gateway has told us the route is not there.
 *
 * Latched rather than re-probed per write: an older gateway would otherwise
 * collect one 404 per burst for the rest of the session. Cleared on disconnect
 * and on a server-URL change, which is what makes it a latch and not an opt-out.
 */
let _activeDocumentUnsupported = false;

/** Suppresses the notify the `created` write-back would otherwise trigger. */
let _writingBackCreatedRef = false;

export const _activeDocumentGuard = createGenerationGuard();

export const _activeDocumentDebounce = createTrailingEdgeDebounce<void>(
  ACTIVE_DOCUMENT_DEBOUNCE_MS,
  () => { void _sendActiveDocument({}); },
);

/**
 * May anything go on the wire right now?
 *
 * The `connected` gate is F12's other half: it is what keeps a notify from
 * firing at a gateway that is not there — and it is also what makes the roughly
 * ten existing ProjectStore write-path tests, which run with no gateway and no
 * `fetch` mock, into no-ops instead of real requests against a dead URL.
 */
export function _mayNotifyConnect(): boolean {
  if (skipsConnectGateway()) return false;
  if (isUsageLocked()) return false;
  // plan-2394 E13: a project opened through CONNECT's folder list never registers itself (E1: service tab may).
  if (connectAutoIntegrationSuppressed()) return false;
  // plan-2687 fix 1/6, fix 2/2: the service exception needs a known seat state (own seat, or none at all).
  const seat = getConnectWriteSeat(); if (isConnectSourcedProjectOpen() && !(seat.supported ? seat.mine : seat.unsupported)) return false;
  if (usesDocumentLease()) return false;
  if (_activeDocumentUnsupported) return false;
  return _store.getSnapshot().state === 'connected';
}

/** plan-2687 fix 2/3: when the service tab's seat gate opens, it reports its document once more. */
export function notifyActiveDocumentAfterSeat(): void { if (_mayNotifyConnect()) _activeDocumentDebounce.schedule(undefined); }

/**
 * The callback the project store calls after a config-bearing write.
 *
 * Debounced on the TRAILING edge on purpose: the point is to describe the state
 * a burst of writes left behind, and a leading call would describe the state
 * before the last one landed.
 */
function _onProjectChanged(): void {
  observeMetadataDocument();
  // The write-back of a `created` ref is itself a manifest write; without this
  // the answer to a notify would schedule the next one, forever one round-trip
  // behind. CONNECT already knows about that file — it made it.
  if (_writingBackCreatedRef) return;
  _kickConnectFile();
  if (!_mayNotifyConnect()) return;
  _activeDocumentDebounce.schedule(undefined);
}

/**
 * Push a pending notify out before the page goes away (F10).
 *
 * `sendBeacon` rather than a `fetch`, because it is the only transport the
 * browser promises to finish after the document is gone. It cannot carry the
 * `X-API-Key` header — which is exactly why this is a best-effort flush of
 * something already scheduled and never the normal path: on a loopback gateway
 * the peer rule admits it, and anywhere else the worst case is the state the
 * missing notify would have left anyway.
 *
 * `pagehide` and `visibilitychange`, explicitly NOT `beforeunload`/`unload` —
 * those two are unreliable on mobile and are the documented wrong choice (MDN).
 */
function _flushActiveDocumentOnHide(): void {
  if (!_activeDocumentDebounce.hasPending()) return;
  _activeDocumentDebounce.cancel();
  if (!_mayNotifyConnect()) return;
  if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') return;
  const identity = _activeDocumentIdentity();
  try {
    navigator.sendBeacon(
      `${_store.getSnapshot().serverUrl}${ACTIVE_DOCUMENT_ROUTE}`,
      new Blob([JSON.stringify({ ...identity, force: false })], { type: 'application/json' }),
    );
  } catch {
    // A refused beacon costs a rescan the next notify will do anyway.
  }
}

const _onPageHide = (): void => { _flushActiveDocumentOnHide(); };
const _onVisibilityChange = (): void => {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    _flushActiveDocumentOnHide();
  }
};

let _notifierInstalled = false;
let _unsubscribeDocumentView: (() => void) | null = null;

// plan-2284: load connect-file-sync only if connected, projectless and a connectRef is open.
let _fileSync: typeof import('./connect-file-sync') | null = null;
let _scoped: { url: string; v: boolean } | null = null;

/**
 * The open document changed — the second trigger beside the write paths (F2).
 *
 * Debounced through the same window rather than sent at once: opening a
 * document republishes this seam several times (the base, then the view), and
 * a burst of identical notifications is what the trailing edge is for.
 */
function _onOpenDocumentChanged(): void {
  observeMetadataDocument();
  isServiceDocumentOpen(); // fix 1/5: freezes the service tab's start document at its first open
  if (connectAutoIntegrationSuppressed()) {
    if (viewerService.sessionId) blockConnectDocumentValues(); // Keep the reserved start lease while away.
    else void syncConnectFolderLease();
    return;
  }
  const id = _activeDocumentIdentity();
  const lease = getConnectLease();
  if (usesDocumentLease() && (lease.document?.documentId !== id.id || lease.document?.projectId !== id.projectId)) blockConnectDocumentValues();
  _kickConnectFile();
  if (!_mayNotifyConnect()) return;
  _activeDocumentDebounce.schedule(undefined);
}

/**
 * Wire the project store's change notifier to this gateway — the HMI half of
 * the dependency inversion in `project-store.setProjectChangeNotifier`.
 *
 * Called from the CONNECT plugin's `init()`, which is where both halves are
 * already known. Idempotent, and returns its own undo.
 */
export function installConnectActiveDocumentNotifier(): () => void {
  if (!_notifierInstalled) {
    observeMetadataDocument();
    getProjectStore().setBeforeConnectDocumentClose(async () => {
      blockConnectDocumentValues();
      if (_fileSync) await _fileSync.leaveConnectDocument();
      else if (!viewerService.sessionId && connectAutoIntegrationSuppressed()) await syncConnectFolderLease(null);
    });
    getProjectStore().setProjectChangeNotifier(_onProjectChanged);
    _unsubscribeDocumentView = subscribeActiveDocumentView(_onOpenDocumentChanged);
    if (typeof window !== 'undefined') window.addEventListener('pagehide', _onPageHide);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', _onVisibilityChange);
    }
    _notifierInstalled = true;
  }
  return uninstallConnectActiveDocumentNotifier;
}

export function uninstallConnectActiveDocumentNotifier(): void {
  if (!_notifierInstalled) return;
  getProjectStore().setProjectChangeNotifier(null);
  getProjectStore().setBeforeConnectDocumentClose(null);
  _unsubscribeDocumentView?.();
  _unsubscribeDocumentView = null;
  if (typeof window !== 'undefined') window.removeEventListener('pagehide', _onPageHide);
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', _onVisibilityChange);
  }
  _activeDocumentDebounce.cancel();
  _notifierInstalled = false;
}

// ── Test Helpers ───────────────────────────────────────────────────────

/** @internal Reset store state (for testing only). */
export function _resetConnectStore(): void {
  _observedDocument = undefined;
  clearConnectWriteRefusals();
  resetConnectDocumentLease();
  resetConnectWriteSeat();
  _autoMapDiscovery.clear();
  _scoped = null;
  _fileSync?._resetConnectFileSync();
  _activeDocumentUnsupported = false;
  _writingBackCreatedRef = false;
  _activeDocumentGuard.invalidate();
  _activeDocumentDebounce.cancel();
  clearActiveDocumentState();
  _statusFailCount = 0;
  _statusGeneration++;
  hasFetchedConnectThisSession = false;
  connectNewsFetchInFlight = false;
  clearConnectBridges();
  _resetConfigRefresh();
  resetConnectPerformance();
  _store.set({
    serverUrl: defaultGatewayUrl(),
    state: 'disconnected',
    errorMessage: '',
    errorKind: undefined,
    serverVersion: '',
    serverBuild: '',
    serverBuildDate: '',
    gatewayUnreachable: false,
    lastStatusUpdate: 0,
    interfaces: [],
    interfaceStatus: {},
    activeProfile: null,
    activeProfileModel: null,
    availableTypes: null,
    activeInterfaceId: null,
    discoveredSignals: [],
    browseCache: undefined,
    discoverySparkplug: undefined,
    discoveryNotes: undefined,
    discoveryLoading: false,
    updateSupported: false,
    updateReason: null,
    revealSupported: false,
    autoMapReport: null,
    autoMapBusy: false,
    reconcileReports: {},
    logOpen: false,
    editInterfaceId: null,
    optionsRequest: null,
  });
}

/** Loaded operations install fast paths; first use crosses the lazy boundary. */
interface ConnectOpsHooks {
  ensureInterfaceTypes(): Promise<void>;
  reloadConnectBridges(): Promise<void>;
  _kickConnectFile(): void;
  _runConfigRefresh(): Promise<void>;
  _sendActiveDocument(opts: { force?: boolean }): Promise<void>;
}
let _connectOpsHooks: ConnectOpsHooks | null = null;
export function setConnectOpsHooks(hooks: ConnectOpsHooks): void { _connectOpsHooks = hooks; }
function _kickConnectFile(): void {
  // plan-2394 E13: no automatic file sync for a CONNECT-folder project (E1: service tab may).
  if (connectAutoIntegrationSuppressed()) return;
  if (_connectOpsHooks) { _connectOpsHooks._kickConnectFile(); return; }
  if (_store.getSnapshot().state !== 'connected') return;
  void withOpContext(() => import('./connect-config-ops'), ops => ops._kickConnectFile()).catch(_reportLazyOpError);
}
function _runConfigRefresh(): Promise<void> {
  if (_connectOpsHooks) return _connectOpsHooks._runConfigRefresh();
  const target = _configTarget();
  // Reserve this generation synchronously, so pushes during loading still share one loop.
  _configRunningEpoch = target.epoch;
  return import('./connect-config-ops').then(ops => {
    if (_isConfigTarget(target)) return ops._runConfigRefresh();
    if (_configRunningEpoch === target.epoch) _configRunningEpoch = -1;
  }).catch(error => {
    if (_configRunningEpoch === target.epoch) _configRunningEpoch = -1;
    _reportLazyOpError(error);
  });
}
function _sendActiveDocument(opts: { force?: boolean }): Promise<void> {
  if (_connectOpsHooks) return _connectOpsHooks._sendActiveDocument(opts);
  return withOpContext(() => import('./connect-config-ops'), ops => ops._sendActiveDocument(opts)).catch(_reportLazyOpError);
}

/** Live access to shared bindings: initialization and resets remain in this module. */
export const _connectState = {
  get _configWriteHook() { return _configWriteHook; },
  set _configWriteHook(value: typeof _configWriteHook) { _configWriteHook = value; },
  get _opsSupport() { return _opsSupport; },
  set _opsSupport(value: typeof _opsSupport) { _opsSupport = value; },
  get _bridgesInFlight() { return _bridgesInFlight; },
  set _bridgesInFlight(value: typeof _bridgesInFlight) { _bridgesInFlight = value; },
  get _interfacesRevision() { return _interfacesRevision; },
  set _interfacesRevision(value: typeof _interfacesRevision) { _interfacesRevision = value; },
  get _interfacesLoaded() { return _interfacesLoaded; },
  set _interfacesLoaded(value: typeof _interfacesLoaded) { _interfacesLoaded = value; },
  get _statusFailCount() { return _statusFailCount; },
  set _statusFailCount(value: typeof _statusFailCount) { _statusFailCount = value; },
  get _interfaceTypesUnsupported() { return _interfaceTypesUnsupported; },
  set _interfaceTypesUnsupported(value: typeof _interfaceTypesUnsupported) { _interfaceTypesUnsupported = value; },
  get hasFetchedConnectThisSession() { return hasFetchedConnectThisSession; },
  set hasFetchedConnectThisSession(value: typeof hasFetchedConnectThisSession) { hasFetchedConnectThisSession = value; },
  get connectNewsFetchInFlight() { return connectNewsFetchInFlight; },
  set connectNewsFetchInFlight(value: typeof connectNewsFetchInFlight) { connectNewsFetchInFlight = value; },
  get _interfaceTypesFetchInFlight() { return _interfaceTypesFetchInFlight; },
  set _interfaceTypesFetchInFlight(value: typeof _interfaceTypesFetchInFlight) { _interfaceTypesFetchInFlight = value; },
  get _configSeq() { return _configSeq; },
  set _configSeq(value: typeof _configSeq) { _configSeq = value; },
  get _statusGeneration() { return _statusGeneration; },
  set _statusGeneration(value: typeof _statusGeneration) { _statusGeneration = value; },
  get _bridges() { return _bridges; },
  set _bridges(value: typeof _bridges) { _bridges = value; },
  get _bridgesGeneration() { return _bridgesGeneration; },
  set _bridgesGeneration(value: typeof _bridgesGeneration) { _bridgesGeneration = value; },
  get _configEpoch() { return _configEpoch; },
  set _configEpoch(value: typeof _configEpoch) { _configEpoch = value; },
  get _configRunningEpoch() { return _configRunningEpoch; },
  set _configRunningEpoch(value: typeof _configRunningEpoch) { _configRunningEpoch = value; },
  get _configWanted() { return _configWanted; },
  set _configWanted(value: typeof _configWanted) { _configWanted = value; },
  get _configForce() { return _configForce; },
  set _configForce(value: typeof _configForce) { _configForce = value; },
  get _configAbort() { return _configAbort; },
  set _configAbort(value: typeof _configAbort) { _configAbort = value; },
  get _configRefreshCount() { return _configRefreshCount; },
  set _configRefreshCount(value: typeof _configRefreshCount) { _configRefreshCount = value; },
  get _configInstance() { return _configInstance; },
  set _configInstance(value: typeof _configInstance) { _configInstance = value; },
  get _configApplied() { return _configApplied; },
  set _configApplied(value: typeof _configApplied) { _configApplied = value; },
  get _configRetryDelays() { return _configRetryDelays; },
  set _configRetryDelays(value: typeof _configRetryDelays) { _configRetryDelays = value; },
  get _activeDocumentUnsupported() { return _activeDocumentUnsupported; },
  set _activeDocumentUnsupported(value: typeof _activeDocumentUnsupported) { _activeDocumentUnsupported = value; },
  get _writingBackCreatedRef() { return _writingBackCreatedRef; },
  set _writingBackCreatedRef(value: typeof _writingBackCreatedRef) { _writingBackCreatedRef = value; },
  get _fileSync() { return _fileSync; },
  set _fileSync(value: typeof _fileSync) { _fileSync = value; },
  get _scoped() { return _scoped; },
  set _scoped(value: typeof _scoped) { _scoped = value; },
};

// REST is usable from the eager core without evaluating the operations module.
setConnectRestHooks({ connectRestFetch, _store, _connectState, NonGatewayResponseError, humanizeConnectError });
