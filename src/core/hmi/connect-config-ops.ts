// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** CONNECT config ops (plan-2364). */

import {
  _store,
  isLocalGatewayTarget,
  type OpsBody,
  _isConfigTarget,
  ConnectConfigOutcomeUnknownError,
  type OpsBase,
  _connectState,
  ConnectConfigLimitError,
  _configTarget,
  _expectedRevision,
  _refused,
  readConfigRevision,
  _isJsonResponse,
  _advanceRevisions,
  OPS_KNOWN_CODES,
  humanizeConnectError,
  ConnectConfigConflictError,
  ConnectConfigOpsRejectedError,
  _opsTouchInterfaces,
  _opsTouchBridges,
  CONNECT_OPS_REQUIRED_MESSAGE,
  HEALTH_TIMEOUT_MS,
  _setAutoConnectOptOut,
  NonGatewayResponseError,
  _mayAdoptFallbackGateway,
  FALLBACK_GATEWAY_URL,
  setServerUrl,
  _recordUserConnected,
  _markInterfacesWritten,
  normalizeConnectInterface,
  _commitInterfaces,
  STATUS_FAIL_THRESHOLD,
  type StatusInterfaceRow,
  parseInterfaceStatusRow,
  mapDiagnoseStatus,
  interfacePatchOf,
  mirrorOpsFor,
  _setBridgesLocal,
  mappingOpsFor,
  _commitBridges,
  _olderRevision,
  type LoadedConfig,
  _offerLoadedConfig,
  _mergeDemand,
  _configRetryWait,
  _kickConfigRefresh,
  ACTIVE_DOCUMENT_ROUTE,
  _mayNotifyConnect,
  _activeDocumentIdentity,
  connectAutoIntegrationSuppressed,
  _activeDocumentGuard,
  _activeDocStore,
  getConnectSnapshot,
  _activeDocumentDebounce,
} from './connect-state';
import { connectRestFetch, connectRestHeaders, _gatewayFetch, _errorMessage, _readGatewayJson, _fetchJson } from './connect-rest';
import type {
  ConnectConfigOp,
  ConnectConfigOpsCommit,
  ConnectConfigOpResult,
  GatewayHealth,
  ConnectSignalSchema,
  ConnectInterfaceType,
  ConnectInterface,
  ConnectInterfaceStatus,
  ConnectMirrorRule,
  ConnectSignalMapping,
  ConfigLoadOptions,
  ConfigLoadResult,
  ConnectProfileList,
  ConnectLogEntry,
  ConnectActiveDocumentRequest,
  ConnectActiveDocumentOutcome,
} from './connect-types';
import { usesDocumentLease, connectDocumentContext, configureDocumentLease, connectMutationStarted, getConnectLease,
  setConnectFolderDocumentProvider } from './connect-document-lease';
import { isUsageLocked, whenUsageGranted, needsTermsForAction, requireTermsForAction, TERMS_REFUSAL, viewerService } from './usage-gate';
import { configOpsLimitError } from './connect-ops-limits';
import { fetchLicenseStatus } from './license-store';
import { fetchConnectNews } from '../news-store';
import { type ConnectWriteSeats, updateConnectWriteSeats } from './connect-write-seat';
import { getProjectStore } from '../project/project-store';
import { setConnectOpsHooks } from './connect-state';
import { applyConnectPerformanceFromHealth } from './connect-performance';
import { setConnectClockTickCapability } from '../../interfaces/connect-clock-tick';
import { setConnectRestHooks } from './connect-rest';
import { gatewayNetworkPermission, isGatewayLoopback, type GatewayPermissions } from './connect-network-permission';
import type { GatewayErrorKind } from './connect-types';

/**
 * plan-2404 P6: told about every interface write, so the name-conflict Problems entry lives in a module this
 * chunk does not import (`connect-name-conflict.ts`, installed by `src/plugins/connect-ops-viewer.ts`): the embed reaches
 * this chunk, and its HMI graph is ratcheted.
 */
export interface ConnectInterfaceWriteObserver {
  /** A write of `interfaceId` was accepted, or the interface was removed. */
  accepted(interfaceId: string): void;
  /** CONNECT refused a write of `interfaceId` with these error lines (`400 ops-rejected`). */
  rejected(interfaceId: string, errors: readonly string[], serverUrl: string): void;
  /** The interface list of `serverUrl` was (re)loaded. */
  listed(serverUrl: string, interfaceIds: readonly string[]): void;
}
let _writeObserver: ConnectInterfaceWriteObserver | null = null;
/** Install (or with `null` remove) the interface write observer; one at a time. */
export function setConnectInterfaceWriteObserver(observer: ConnectInterfaceWriteObserver | null): void {
  _writeObserver = observer;
}

/**
 * Ask the gateway to open `path` (project-relative) in the host's file manager.
 *
 * ## Every refusal retires the verb, and none of them opens a dialog
 *
 * A reveal is a convenience, so a failure may cost the user nothing but the entry disappearing
 * (plan-446 Phase 2). Any answer other than 204 therefore clears {@link ConnectSnapshot.revealSupported}
 * — 403 (the page moved to a remote origin between render and click), 404 (an older gateway with no
 * such route, or a file that is gone), 409 (the project root was dropped). The flag comes back on
 * the next `/health`, which is what makes this a probe rather than a permanent opt-out.
 *
 * A NETWORK failure is deliberately not one of those cases: it says nothing about the capability,
 * and the gateway-unreachable state already has an owner.
 *
 * @returns true when the gateway confirmed the reveal.
 */
export async function revealInExplorer(path: string): Promise<boolean> {
  const baseUrl = _store.getSnapshot().serverUrl;
  let resp: Response;
  try {
    resp = await connectRestFetch(`${baseUrl}/project/reveal`, {
      method: 'POST',
      body: JSON.stringify({ path }),
    });
  } catch {
    return false;
  }
  if (resp.status === 204) return true;
  _store.set({ revealSupported: false });
  return false;
}

/**
 * True when the page-load auto-probe of the stored gateway URL cannot surface
 * Chrome's Local Network Access permission prompt: loopback page origin,
 * non-local gateway target, a browser without the LNA permission gate, or the
 * permission already granted. While the permission is undecided ('prompt') the
 * silent probe must be skipped — it would fire the browser prompt on every
 * page load; the explicit Connect action in the CONNECT panel stays the one
 * place where the browser may ask.
 *
 * ⚠️ Still load-bearing after plan-363. The single-launcher work removed the *second local server*,
 * not the hosted-WEB arrangement: for user group 4 the page origin stays public while the gateway
 * stays on localhost, so this is the live path — not dead code awaiting removal. The loopback
 * fast path on the first line is what makes every local mode (group 1–3) skip the question
 * entirely, because there CONNECT is both the page origin and the gateway.
 */
export async function canSilentlyProbeGateway(
  serverUrl = _store.getSnapshot().serverUrl,
  pageOrigin = typeof location === 'undefined' ? '' : location.origin,
  permissions: GatewayPermissions | undefined = typeof navigator === 'undefined' ? undefined : navigator.permissions,
): Promise<boolean> {
  // Same origin (a gateway behind the page's own reverse proxy) is no LNA transition.
  try {
    if (isGatewayLoopback(new URL(pageOrigin).hostname) || new URL(serverUrl).origin === pageOrigin) return true;
  } catch { /* malformed or opaque page origin */ }
  if (!isLocalGatewayTarget(serverUrl)) return true;
  const state = await gatewayNetworkPermission(serverUrl, permissions);
  // Permission name unknown → this browser has no LNA gate, probing is silent.
  return state === undefined || state === 'granted';
}

async function _readOpsBody(resp: Response): Promise<OpsBody> {
  // A test double without a body reader is not a broken connection: treat it as "no body".
  if (typeof (resp as Partial<Response>).text !== 'function') return { kind: 'json', body: null };
  let text: string;
  try {
    text = await resp.text();
  } catch {
    return { kind: 'read-failed' };
  }
  if (!text) return { kind: 'json', body: null };
  try {
    const parsed: unknown = JSON.parse(text);
    return { kind: 'json', body: parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : null };
  } catch {
    return { kind: 'invalid' };
  }
}

/**
 * A batch whose outcome the browser cannot know (the answer broke off after CONNECT accepted the
 * request): it may or may not have been committed. The configuration is reloaded before this throws;
 * nothing is retried and no older route is tried.
 */
async function _outcomeUnknown(target: { epoch: number; baseUrl: string }): Promise<never> {
  if (_isConfigTarget(target)) {
    try { await _reloadAfterConflict(); } catch { /* the message below still applies */ }
  }
  throw new ConnectConfigOutcomeUnknownError();
}

/** Preserve the storage cause; acknowledge recovery only for caches accepted in the same context. */
export async function persistFailure(message: string, target = _configTarget(), document = connectDocumentContext()): Promise<never> {
  const seq = ++_connectState._configSeq;
  let reloaded = false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    if (_isConfigTarget(target) && document === connectDocumentContext()) {
      const [interfaces, bridges] = await Promise.all([
        fetchInterfacesResult({ baseUrl: target.baseUrl, signal: controller.signal }),
        fetchBridgesResult({ baseUrl: target.baseUrl, signal: controller.signal }),
      ]);
      if (_isConfigTarget(target) && document === connectDocumentContext()
          && interfaces.kind === 'ok' && bridges.kind === 'ok') {
        const acceptedInterfaces = _commitInterfaces(seq, interfaces.value, interfaces.revision ?? null);
        const acceptedBridges = _commitBridges(seq, { ...bridges.value, supported: true }, bridges.revision ?? null);
        reloaded = acceptedInterfaces && acceptedBridges;
      }
    }
  } catch { /* The original save failure remains the cause. */ }
  finally { clearTimeout(timeout); }
  throw new ConnectConfigOutcomeUnknownError(message + (reloaded
    ? ' Configuration reloaded - check it before saving again.'
    : ' reload failed - reopen the panel'));
}

/**
 * Send one batch to `POST /config/ops`. Returns null when the gateway has no write core (the caller
 * then uses its pre-ops route); throws {@link ConnectConfigConflictError} on a revision conflict (after
 * reloading interfaces and bridges), {@link ConnectConfigOpsRejectedError} on a rejected batch,
 * {@link ConnectConfigOutcomeUnknownError} when the answer broke off (after reloading),
 * {@link ConnectConfigLimitError} for a batch over CONNECT's size limits (nothing sent) and a plain
 * Error for everything else.
 *
 * "No write core" is decided only on a gateway whose write core was never seen (plan-2025 P7 review
 * fix 1): a 404/405, or a 200 that is unmistakably something else (an HTML page, JSON without the ops
 * fields, no store revision headers). Once one valid ops answer was seen for this target, no answer
 * ever takes that back.
 */
async function _postConfigOps(ops: ConnectConfigOp[], base: OpsBase, preparedContext?: number): Promise<ConnectConfigOpsCommit | null> {
  if (usesDocumentLease() && ops.some(op => op.op === 'interface.add') && preparedContext !== connectDocumentContext()) {
    throw new Error('Create interfaces through connect.interfaceCreate for the open document.');
  }
  if (_connectState._opsSupport === false) return null;
  const limit = configOpsLimitError(ops);
  if (limit) throw new ConnectConfigLimitError(limit);
  const baseUrl = _store.getSnapshot().serverUrl;
  const target = _configTarget();
  const document = connectDocumentContext();
  const expected = _expectedRevision(base);
  const confirmed = _connectState._opsSupport === true;
  let resp: Response;
  try {
    resp = await _gatewayFetch(`${baseUrl}/config/ops`, {
      method: 'POST',
      body: JSON.stringify({
        ...(expected ? { expectedRevision: expected.revision, expectedInstance: expected.instance } : {}),
        ops,
      }),
    });
  } catch (err) {
    if (_refused(err)) throw err;
    // No answer at all (the request may not even have left): never a reason to fall back.
    console.warn('[connect-store] request to config/ops failed:', err instanceof Error ? err.name : '', err instanceof Error ? err.message : String(err));
    throw new Error(_friendlyError(err, baseUrl));
  }
  const markSupported = (): void => { if (_isConfigTarget(target)) _connectState._opsSupport = true; };
  const legacy = (): null => { if (_isConfigTarget(target)) _connectState._opsSupport = false; return null; };

  if (resp.status === 404 || resp.status === 405) {
    if (!confirmed) return legacy();
    throw new Error(`CONNECT answered HTTP ${resp.status} on its configuration write route — nothing was saved. Reload and try again.`);
  }
  const read = await _readOpsBody(resp);
  if (usesDocumentLease() && !_isConfigTarget(target)) throw new Error('The open CONNECT document changed.');
  // The ops answer carries the store revision headers; a page that is not CONNECT's does not.
  const opsHeaders = readConfigRevision(resp) !== null;
  if (read.kind === 'read-failed') {
    if (opsHeaders) markSupported();
    // 2xx: accepted, maybe committed. 5xx: CONNECT may have persisted before failing. Both unknown.
    if (resp.ok || resp.status >= 500) return _outcomeUnknown(target);
    throw new Error(`HTTP ${resp.status}: ${resp.statusText} — nothing was saved.`);
  }
  const body = read.kind === 'json' ? read.body : null;
  const code = typeof body?.code === 'string' ? body.code : null;
  if (code === 'persist-failed') {
    markSupported();
    return persistFailure(typeof body?.message === 'string' ? body.message : String(body?.error ?? code), target, document);
  }
  if (resp.ok) {
    const outcome = body?.outcome;
    if (outcome !== 'committed' && outcome !== 'unchanged') {
      // Unmistakably not the ops contract (an SPA fallback page, JSON of another route) on a gateway
      // whose write core was never seen and whose answer carries no store revision: an older CONNECT.
      const plainlyOther = read.kind === 'invalid' ? !_isJsonResponse(resp) : true;
      if (!confirmed && !opsHeaders && plainlyOther) return legacy();
      if (opsHeaders) markSupported();
      return _outcomeUnknown(target);
    }
    markSupported();
    const commit: ConnectConfigOpsCommit = {
      outcome,
      revision: Number(body!.revision),
      instance: typeof body!.instance === 'string' ? body!.instance : '',
      results: Array.isArray(body!.results) ? body!.results as ConnectConfigOpResult[] : [],
      warnings: Array.isArray(body!.warnings)
        ? (body!.warnings as unknown[]).filter((w): w is string => typeof w === 'string')
        : [],
    };
    if (_isConfigTarget(target)) _advanceRevisions(expected, commit);
    return commit;
  }
  if (!code || !OPS_KNOWN_CODES.has(code)) {
    // A 5xx of a gateway known to have the write core: it may have persisted before failing.
    if (resp.status >= 500 && (confirmed || opsHeaders)) return _outcomeUnknown(target);
    throw new Error(humanizeConnectError(typeof body?.error === 'string' && body.error ? body.error : `HTTP ${resp.status}: ${resp.statusText}`));
  }
  markSupported();
  if (code === 'revision-conflict') {
    if (_isConfigTarget(target)) await _reloadAfterConflict();
    throw new ConnectConfigConflictError();
  }
  if (code === 'ops-rejected') {
    const errors = Array.isArray(body?.errors)
      ? (body!.errors as unknown[]).filter((e): e is string => typeof e === 'string')
      : [];
    const results = Array.isArray(body?.results) ? body!.results as ConnectConfigOpResult[] : [];
    throw new ConnectConfigOpsRejectedError(errors, results);
  }
  if (code === 'CONFIG_BUSY') throw new Error('CONNECT is busy with another configuration change — try again in a moment.');
  throw new Error(typeof body?.error === 'string' && body.error ? body.error : code);
}

/** A conflict: show the gateway's state again before the user is told to look at it. */
async function _reloadAfterConflict(): Promise<void> {
  _connectState._bridgesInFlight = null;
  await Promise.all([fetchInterfaces(), reloadConnectBridges()]);
}

/** Re-read what an accepted batch changed, so the caches show what the gateway stored (ids, normalised values). */
async function _refreshAfterOps(commit: ConnectConfigOpsCommit, ops: readonly ConnectConfigOp[]): Promise<void> {
  if (commit.outcome !== 'committed') return;
  const work: Promise<void>[] = [];
  if (_opsTouchInterfaces(ops)) work.push(fetchInterfaces());
  if (_opsTouchBridges(ops)) {
    // A load that started before the batch must not be handed out as the fresh one.
    _connectState._bridgesInFlight = null;
    work.push(reloadConnectBridges());
  }
  await Promise.all(work);
}

/**
 * Run a batch through the write core; null = the gateway has none (use the old route). An accepted
 * batch has already been re-read into the caches when this resolves.
 */
export async function _runConfigOps(ops: ConnectConfigOp[], base: OpsBase, preparedContext?: number): Promise<ConnectConfigOpsCommit | null> {
  const identity = connectDocumentContext();
  const commit = await _postConfigOps(ops, base, preparedContext);
  if (usesDocumentLease() && identity !== connectDocumentContext()) throw new Error('The open CONNECT document changed.');
  if (commit) await _refreshAfterOps(commit, ops);
  return commit;
}

/**
 * Public batch entry for the address sources (Fill from controller, table import): one atomic batch
 * on the interface list the user saw. Throws {@link CONNECT_OPS_REQUIRED_MESSAGE} when the gateway
 * has no write core — those actions exist only with it (FillEmpty and the end-state validation are
 * gateway semantics, there is no honest pre-ops equivalent).
 */
export async function applyConnectConfigOps(ops: ConnectConfigOp[]): Promise<ConnectConfigOpsCommit> {
  if (needsTermsForAction() && !await requireTermsForAction('Change CONNECT configuration')) throw new Error(TERMS_REFUSAL);
  if (ops.length === 0) {
    const r = _connectState._interfacesRevision;
    return { outcome: 'unchanged', revision: r?.revision ?? -1, instance: r?.instance ?? '', results: [], warnings: [] };
  }
  const commit = await _runConfigOps(ops, 'interfaces');
  if (!commit) throw new Error(CONNECT_OPS_REQUIRED_MESSAGE);
  return commit;
}

/**
 * Read `/health` from one base URL and insist the answer is a gateway's — reachable, JSON, and
 * `status` either `ok` or `starting` (a supervised dev server still coming up is a gateway too).
 * Throws on a network error, a timeout, a non-2xx answer, an HTML answer (a viewer, not a gateway)
 * and any other status. Exported for the AI Bridge diagnosis (plan-541), which tells `starting`
 * apart from `ok` itself.
 */
export async function fetchGatewayHealth(
  baseUrl: string,
  diagnostics?: Parameters<typeof classifyGatewayProbeFailure>[2],
): Promise<GatewayHealth> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  let resp: Response;
  try {
    resp = await connectRestFetch(`${baseUrl}/health`, { signal: controller.signal });
  } catch (error) {
    clearTimeout(timeout);
    const errorKind = await classifyGatewayProbeFailure(error, baseUrl, diagnostics);
    if (errorKind) throw Object.assign(error instanceof Error ? error : new Error(String(error)), { errorKind });
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  if (!resp.ok) throw new Error(await _errorMessage(resp));
  const health = await _readGatewayJson<GatewayHealth>(resp, baseUrl);
  if (health.status !== 'ok' && health.status !== 'starting') {
    throw new Error(`Server reports status: ${health.status}`);
  }
  return health;
}

/**
 * Turn a fetch failure into an operator-readable message. Network-level failures
 * ("Failed to fetch" / "NetworkError…") name the likely cause and the next step
 * instead of leaking the browser's internal wording.
 */
export function _friendlyError(err: unknown, serverUrl: string, errorKind?: GatewayErrorKind, pageOrigin = typeof location === 'undefined' ? '' : location.origin): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (errorKind === 'refused-origin') {
    return `realvirtual CONNECT is running at ${serverUrl} but does not accept this page. On that machine open the CONNECT tray, Details > Allowed origins > Add origin, and enter ${pageOrigin}. Then connect again.`;
  }
  if (errorKind === 'lna-blocked') {
    return `The browser blocks this page from reaching ${serverUrl} (local network access). Allow local network access for this site in the browser's site settings, or ask your administrator to allow it by policy, then connect again.`;
  }
  if (errorKind === 'lna-undecided') {
    return `No gateway answered at ${serverUrl}. Either realvirtual CONNECT is not running on that machine, or the browser did not let this page reach the local network. If the browser asks to access devices or apps on your local network, choose Allow, then connect again. If no question appears, allow local network access for this site in the browser's site settings or ask your administrator.`;
  }
  if (err instanceof NonGatewayResponseError) {
    return `${err.baseUrl} served the viewer, not the realvirtual CONNECT gateway. `
      + `CONNECT is probably running on a different port - enter its address under the settings gear, `
      + `for example ${FALLBACK_GATEWAY_URL}.`;
  }
  if (errorKind === 'timeout' || (err instanceof DOMException && err.name === 'AbortError')) {
    return `No gateway answered at ${serverUrl} within ${HEALTH_TIMEOUT_MS / 1000} s. `
      + 'Start realvirtual CONNECT on that machine, then connect again.';
  }
  if (err instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(msg)) {
    return `No gateway answered at ${serverUrl}. Start realvirtual CONNECT on that machine, then connect again.`;
  }
  return humanizeConnectError(msg);
}

/** Diagnose only a failed health fetch. One anonymous opaque probe at most, never on local/same-origin pages. */
export async function classifyGatewayProbeFailure(
  error: unknown,
  serverUrl: string,
  {
    pageOrigin = typeof location === 'undefined' ? '' : location.origin,
    fetch: probeFetch = globalThis.fetch,
    permissions = (typeof navigator === 'undefined' ? undefined : navigator.permissions) as GatewayPermissions | undefined,
    timeoutMs = HEALTH_TIMEOUT_MS,
  }: { pageOrigin?: string; fetch?: typeof fetch; permissions?: GatewayPermissions | null; timeoutMs?: number } = {},
): Promise<GatewayErrorKind | undefined> {
  if (error instanceof DOMException && error.name === 'AbortError') return 'timeout';
  if (!(error instanceof TypeError)) {
    // Preserve the existing friendly network-error cases without spending a diagnostic request.
    const message = error instanceof Error ? error.message : String(error);
    return /failed to fetch|networkerror|load failed/i.test(message) ? 'unreachable' : undefined;
  }
  try {
    if (isGatewayLoopback(new URL(pageOrigin).hostname) || new URL(serverUrl).origin === pageOrigin) return 'unreachable';
  } catch { return 'unreachable'; }
  // Re-read AFTER the failed fetch: its permission prompt may have changed the state.
  const permission = isLocalGatewayTarget(serverUrl)
    ? await gatewayNetworkPermission(serverUrl, permissions ?? undefined) : undefined;
  if (permission === 'denied') return 'lna-blocked';
  if (permission === 'prompt') return 'lna-undecided';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await probeFetch(`${serverUrl}/health`, {
      mode: 'no-cors', cache: 'no-store', credentials: 'omit', signal: controller.signal,
    });
    return 'refused-origin';
  } catch (probeError) {
    return probeError instanceof DOMException && probeError.name === 'AbortError' ? 'timeout' : 'unreachable';
  } finally { clearTimeout(timeout); }
}

/** Read `/health` from one base URL and insist the answer is a HEALTHY gateway's (`status: ok`). */
async function _fetchGatewayHealth(baseUrl: string): Promise<GatewayHealth> {
  const health = await fetchGatewayHealth(baseUrl);
  if (health.status !== 'ok') throw new Error(`Server reports status: ${health.status}`);
  return health;
}

/**
 * Connect to CONNECT server: check /health, then load interfaces.
 *
 * `explicit: true` marks a connect the user asked for (Connect button / Enter in the URL
 * field) as opposed to the page-load auto-probe. Only an explicit success records
 * {@link hasUserConnectedBefore}, which is what later allows the auto-probe to touch a
 * local gateway from a hosted origin.
 */
export async function connectToServer(opts?: { explicit?: boolean; serverUrl?: string }): Promise<void> {
  if (opts?.explicit) {
    if (!await requireTermsForAction('Connect to realvirtual CONNECT')) return;
  } else if (isUsageLocked()) await whenUsageGranted();
  if (opts?.serverUrl !== undefined) setServerUrl(opts.serverUrl);
  setConnectClockTickCapability(_store.getSnapshot().serverUrl, false);
  _connectState._interfacesLoaded = false;
  _setAutoConnectOptOut(false);
  _store.set({ state: 'connecting', errorMessage: '', errorKind: undefined });
  // Health can outlive a URL switch or an explicit disconnect. Only the
  // attempted gateway may start a configuration read or publish an error.
  let generation = _connectState._statusGeneration;
  const currentGateway = () => generation === _connectState._statusGeneration;

  try {
    const attemptedUrl = _store.getSnapshot().serverUrl;
    let health: GatewayHealth;
    try {
      health = await _fetchGatewayHealth(attemptedUrl);
    } catch (err) {
      // Exactly one recovery attempt, and only for the one diagnosable case: the derived URL
      // belongs to a web server that is not CONNECT (bare Vite on 5173). CONNECT's own default
      // port is the only other place worth asking. Anything else — including a failing fallback —
      // is reported against the URL the user can see.
      if (!currentGateway()) return;
      if (!(err instanceof NonGatewayResponseError)
        || !_mayAdoptFallbackGateway(attemptedUrl)) throw err;
      health = await _fetchGatewayHealth(FALLBACK_GATEWAY_URL).catch(() => { throw err; });
      if (!currentGateway()) return;
      setServerUrl(FALLBACK_GATEWAY_URL);
      generation = _connectState._statusGeneration;
    }
    if (!currentGateway()) return;
    // Prefer the new version/build fields; fall back to legacy appVersion for older gateways.
    const version = health.version ?? health.appVersion ?? '';
    const build = health.build != null ? String(health.build) : '';
    // CONNECT advertises lease support on /health; the /status poll and the socket handshake
    // detect it too, so no extra round trip is added to connecting.
    const documentLease = health.capabilities?.documentLease === true;
    if (documentLease) {
      const profiles = await fetchProfiles();
      if (!currentGateway()) return;
      configureDocumentLease(true, profiles.projectScoped === true);
    }
    _connectState._statusFailCount = 0;
    setConnectClockTickCapability(_store.getSnapshot().serverUrl, health.capabilities?.clockTick === true);
    _store.set({
      state: 'connected',
      errorMessage: '',
      errorKind: undefined,
      serverVersion: version,
      serverBuild: build,
      serverBuildDate: health.buildDate ?? '',
      gatewayUnreachable: false,
      lastStatusUpdate: Date.now(),
      updateSupported: health.updateSupported === true,
      updateReason: health.updateReason ?? null,
      // Strict `=== true`, like `updateSupported` beside it: an older gateway omits the field, and
      // `undefined` must read as "cannot", never as "unknown, try anyway".
      revealSupported: health.revealSupported === true,
      mappingConversion: health.mappingConversion === true,
    });

    applyConnectPerformanceFromHealth(health.performance);

    if (opts?.explicit) _recordUserConnected();

    // Load interfaces + the gateway's own type catalog after successful connect. The latch is
    // released first: this may well be a different (updated) gateway than the one that 404'd.
    _connectState._interfaceTypesUnsupported = false;
    await fetchInterfaces();
    if (!currentGateway()) return;
    await fetchInterfaceTypes();
    if (!currentGateway()) return;
    queueConnectNewsFetch();
    _kickConnectFile();
  } catch (err) {
    if (!currentGateway()) return;
    console.warn('[connect-store] gateway request failed:', err instanceof Error ? err.name : '', err instanceof Error ? err.message : String(err));
    const errorKind = err instanceof Error ? (err as Error & { errorKind?: GatewayErrorKind }).errorKind : undefined;
    _store.set({
      state: 'error',
      errorMessage: _friendlyError(err, _store.getSnapshot().serverUrl, errorKind),
      errorKind,
      interfaces: [],
    });
    _markInterfacesWritten();
    // An unregistered gateway refuses the connection (LICENSE_REQUIRED), but /license stays open.
    // Load its status anyway so the settings window can offer registration instead of a dead end.
    void fetchLicenseStatus(_store.getSnapshot().serverUrl);
  }
}

/** Starts the non-critical gateway news request without delaying connection success. */
function queueConnectNewsFetch(): void {
  if (_connectState.hasFetchedConnectThisSession || _connectState.connectNewsFetchInFlight) return;
  _connectState.connectNewsFetchInFlight = true;
  const serverUrl = _store.getSnapshot().serverUrl;
  void fetchConnectNews(serverUrl)
    .then((succeeded) => {
      if (succeeded) _connectState.hasFetchedConnectThisSession = true;
    })
    .finally(() => {
      _connectState.connectNewsFetchInFlight = false;
    });
}

/**
 * Fetch the gateway's own interface-type catalog (`GET /interface-types`). Non-fatal: an older
 * gateway without the endpoint simply leaves `availableTypes` at `null`, and the Add-Interface
 * list falls back to the static {@link CONNECT_INTERFACE_TYPES} registry.
 */
export async function fetchInterfaceTypes(): Promise<void> {
  _connectState._interfaceTypesFetchInFlight = true;
  try {
    const baseUrl = _store.getSnapshot().serverUrl;
    const resp = await connectRestFetch(`${baseUrl}/interface-types`);
    // 404 is the ONE answer that means "this gateway has no catalog" (older build) — latch it and
    // fall back to the static registry. Every other failure (gateway still starting, a dropped
    // request, a transient 5xx) leaves the current value alone so this can be retried. The status
    // is read off the response on purpose: the previous version inferred it from the thrown error
    // message, which is formatted for humans and does not reliably carry the code.
    if (resp.status === 404) {
      _connectState._interfaceTypesUnsupported = true;
      _store.set({ availableTypes: null });
      return;
    }
    if (!resp.ok) throw new Error(await _errorMessage(resp));

    const body = await _readGatewayJson<{ types: {
      type: string;
      label: string;
      description: string;
      defaults: Record<string, unknown>;
      /** Signal-authoring schema — absent on older gateways (pre manual-signal support). */
      signals?: ConnectSignalSchema;
      /** Vendor preset marker (plan-457) — absent on older gateways and on plain worker rows. */
      preset?: string | null;
      /** Beta marker — absent on older gateways. */
      beta?: boolean;
      /** Catalog metadata is untrusted and absent on older gateways. */
      group?: unknown;
      keywords?: unknown;
      docSlug?: unknown;
    }[] }>(resp, baseUrl);

    if (Array.isArray(body.types) && body.types.length > 0) {
      _connectState._interfaceTypesUnsupported = false;
      _store.set({
        availableTypes: body.types.map(t => ({
          type: t.type as ConnectInterfaceType,
          label: t.label,
          description: t.description,
          defaults: t.defaults ?? {},
          ...(t.signals ? { signals: t.signals } : {}),
          ...(t.preset ? { preset: t.preset } : {}),
          ...(t.beta === true ? { beta: true } : {}),
          group: typeof t.group === 'string' && t.group.trim() ? t.group : undefined,
          keywords: Array.isArray(t.keywords)
            ? t.keywords.filter((keyword): keyword is string => typeof keyword === 'string')
            : undefined,
          docSlug: typeof t.docSlug === 'string' && t.docSlug.trim() ? t.docSlug : undefined,
        })),
      });
    }
  } catch {
    // Transient — keep whatever we had; ensureInterfaceTypes() will come back for it.
  } finally {
    _connectState._interfaceTypesFetchInFlight = false;
  }
}

/**
 * Re-fetch the type catalog when the connected gateway should have one but we do not: the initial
 * fetch failed transiently, or the gateway was restarted under a session that stayed connected.
 * Cheap and idempotent — resolves immediately once the catalog is there, on a gateway that answered
 * 404, while a fetch is already running, or while disconnected. Callers may invoke it per render;
 * it returns the in-flight promise so a test can await the retry instead of racing it.
 */
export function ensureInterfaceTypes(): Promise<void> {
  if (_connectState._interfaceTypesUnsupported || _connectState._interfaceTypesFetchInFlight) return Promise.resolve();
  const snap = _store.getSnapshot();
  if (snap.state !== 'connected' || snap.availableTypes !== null) return Promise.resolve();
  return fetchInterfaceTypes();
}

/** Fetch the list of configured interfaces from the CONNECT REST API. */
export async function fetchInterfaces(): Promise<void> {
  // Keep readiness on GET failures; reject stale answers (plan-2024).
  const seq = ++_connectState._configSeq;
  const target = _configTarget();
  try {
    const baseUrl = _store.getSnapshot().serverUrl;
    const resp = await connectRestFetch(`${baseUrl}/config/interfaces`);
    if (!resp.ok) throw new Error(await _errorMessage(resp));
    const raw = await _readGatewayJson<ConnectInterface[]>(resp, baseUrl);
    if (!Array.isArray(raw)) throw new Error('Expected CONNECT interface list');
    const ifaces = raw.map(normalizeConnectInterface);
    // plan-2025 F1: the revision of exactly this list — the base of the next write from this tab.
    if (_isConfigTarget(target)) {
      _commitInterfaces(seq, ifaces, readConfigRevision(resp));
      // plan-2404 P6: a name-conflict entry of a deleted interface or of another gateway is retired here.
      _writeObserver?.listed(baseUrl, ifaces.map(i => i.id));
    }
  } catch (err) {
    console.error('[connect-store] Failed to fetch interfaces:', err);
  }
}

/**
 * Fetch live per-interface worker status (/status) and update the snapshot map.
 *
 * Status truthfulness: a network-level fetch failure means the gateway process
 * itself is gone — after {@link STATUS_FAIL_THRESHOLD} consecutive failures the
 * snapshot flips to `gatewayUnreachable` so the UI never keeps showing a green
 * "Connected" for a dead gateway. The next successful poll clears it again.
 * An HTTP error (e.g. 404 on older gateways without /status) still proves the
 * gateway is alive and only leaves the per-interface map untouched.
 *
 * `signal` lets the ONE owner of this poll (`ConnectStatusPoll` in
 * connect-plugin.tsx) put a deadline on a hanging gateway; an aborted request
 * lands in the same branch as any other network failure, which is the truth —
 * a gateway that does not answer within the deadline is not answering.
 */
export async function fetchStatus(opts?: { signal?: AbortSignal }): Promise<void> {
  const serverUrl = _store.getSnapshot().serverUrl;
  const target = _configTarget();
  const generation = _connectState._statusGeneration;
  /** The answer still describes the gateway the UI is pointed at. */
  const current = (): boolean =>
    generation === _connectState._statusGeneration && _isConfigTarget(target);
  // License status shares this established 2 s poll. Starting both requests
  // together avoids a second timer and keeps neither endpoint behind the other.
  const licensePoll = fetchLicenseStatus(serverUrl);
  let resp: Response;
  try {
    resp = await fetch(`${serverUrl}/status`, opts?.signal ? { signal: opts.signal } : undefined);
  } catch {
    if (!current()) { await licensePoll; return; }
    _connectState._statusFailCount++;
    if (_connectState._statusFailCount >= STATUS_FAIL_THRESHOLD && !_store.getSnapshot().gatewayUnreachable) {
      _store.set({ gatewayUnreachable: true });
    }
    await licensePoll;
    return;
  }
  if (!current()) { await licensePoll; return; }
  _connectState._statusFailCount = 0;
  if (!resp.ok) {
    // Older gateways without /status — gateway alive, leave the map untouched.
    _store.set({ gatewayUnreachable: false, lastStatusUpdate: Date.now() });
    await licensePoll;
    return;
  }
  try {
    const data = (await resp.json()) as {
      capabilities?: { documentLease?: boolean };
      writeSeats?: ConnectWriteSeats;
      activeProfile?: string | null;
      activeProfileModel?: string | null;
      interfaces: StatusInterfaceRow[];
    };
    if (!current()) { await licensePoll; return; }
    updateConnectWriteSeats(data.writeSeats); // plan-2687 fix 2/2: none = the gateway has no seats
    if (data.capabilities?.documentLease === true && !getConnectLease().supported) {
      const profiles = await fetchProfiles();
      if (!current()) return;
      configureDocumentLease(true, profiles.projectScoped === true);
      _kickConnectFile();
    }
    const map: Record<string, ConnectInterfaceStatus> = {};
    for (const i of data.interfaces) map[i.id] = parseInterfaceStatusRow(i);
    _store.set({
      interfaceStatus: map,
      activeProfile: data.activeProfile ?? null,
      activeProfileModel: data.activeProfileModel ?? null,
      gatewayUnreachable: false,
      lastStatusUpdate: Date.now(),
    });
  } catch {
    // Malformed body — still a live gateway.
    if (current()) _store.set({ gatewayUnreachable: false, lastStatusUpdate: Date.now() });
  }
  await licensePoll;
}

/**
 * Poll CONNECT's authenticated `GET /diagnose/status` and update `snapshot.rag` (plan-284). Reuses
 * the same 2 s cadence as {@link fetchStatus} (driven by the RAG settings section while it is shown).
 *
 * Robustness (SOL RC9): an {@link AbortController} with a timeout bounds each request; the server URL
 * captured at request start guards against a late/overlapping response overwriting the snapshot after
 * a disconnect or URL change.
 */
export async function fetchDiagnoseStatus(): Promise<void> {
  const url = _store.getSnapshot().serverUrl;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  let resp: Response;
  try {
    resp = await fetch(`${url}/diagnose/status`, { signal: controller.signal });
  } catch {
    return; // network error / abort — keep the last value; connection state drives "offline"
  } finally {
    clearTimeout(timeout);
  }

  // Guard: drop a response that arrived after the URL changed or we disconnected.
  const now = _store.getSnapshot();
  if (now.serverUrl !== url || now.state !== 'connected') return;

  const contentType = resp.headers.get('content-type');
  let json: unknown = null;
  if (resp.ok && contentType && contentType.includes('application/json')) {
    try {
      json = await resp.json();
    } catch {
      json = null;
    }
  }
  _store.set({ rag: mapDiagnoseStatus(resp.status, json, contentType) });
}

/**
 * Add a new interface via REST API. Returns the server-created interface (with its real `id`).
 *
 * `id` is optional: pass one to request a human-readable id (e.g. via {@link nextInterfaceId}),
 * or omit it to let the gateway generate a short GUID (`POST /config/interfaces` fills in
 * `Id` server-side when the field is empty).
 */
export async function addInterface(
  iface: Omit<ConnectInterface, 'id' | 'signals'> & { id?: string },
  preparedContext?: number,
): Promise<ConnectInterface> {
  if (needsTermsForAction() && !await requireTermsForAction('Add CONNECT interface')) throw new Error(TERMS_REFUSAL);
  const context = connectDocumentContext();
  if (usesDocumentLease() && preparedContext !== context) {
    throw new Error('Create interfaces through connect.interfaceCreate for the open document.');
  }
  try {
    const created = normalizeConnectInterface(await _fetchJson<ConnectInterface>('/config/interfaces', {
      method: 'POST',
      body: JSON.stringify(iface),
    }));
    if (usesDocumentLease() && context !== connectDocumentContext()) throw new Error('The open CONNECT document changed.');
    _store.set(prev => ({ ...prev, interfaces: [...prev.interfaces, created] }));
    _markInterfacesWritten();
    return created;
  } catch (err) {
    console.error('[connect-store] Failed to add interface:', err);
    throw err;
  }
}

/** CODESYS source writes participate in the same revision/file-sync door as interface edits. */
export async function fetchCodesys4Source(method: 'GET' | 'POST', args: { interfaceId: string; path?: string; apply?: boolean }, signal?: AbortSignal): Promise<Response> {
  if (needsTermsForAction() && !await requireTermsForAction('Read or write controller source')) throw new Error(TERMS_REFUSAL);
  const base = _store.getSnapshot().serverUrl;
  return _gatewayFetch(`${base}/api/codesys4/source${method === 'GET' ? `?interfaceId=${encodeURIComponent(args.interfaceId)}` : ''}`, {
    method, signal, ...(method === 'POST' ? { body: JSON.stringify(args) } : {}),
  });
}

/**
 * Update an existing interface via REST API.
 *
 * CONNECT's `PUT /config/interfaces/{id}` REPLACES the whole interface, so any field
 * absent from the body resets to its server-side default — most damagingly `Type → ""`,
 * which makes the WorkerManager start no worker (no connection, no decoded signals).
 * We therefore merge the partial `patch` onto the current interface and always send the
 * complete object.
 */
export async function updateInterface(id: string, patch: Partial<ConnectInterface>): Promise<void> {
  if (needsTermsForAction() && !await requireTermsForAction('Update CONNECT interface')) throw new Error(TERMS_REFUSAL);
  try {
    const existing = _store.getSnapshot().interfaces.find(i => i.id === id);
    // plan-2025 F10 (matrix B1/B8): through the write core, only the fields that really change travel
    // — a stale snapshot can no longer revert another writer's `allowWebToPlc` or signal edit, and
    // the revision turns a snapshot that moved on into a visible conflict.
    if (await _runConfigOps([{ op: 'interface.patch', interfaceId: id, patch: interfacePatchOf(existing, patch) }], 'interfaces')) {
      _writeObserver?.accepted(id);
      return;
    }
    // Older CONNECT: the whole interface, merged from the snapshot (the pre-ops route).
    const body: Partial<ConnectInterface> = existing ? { ...existing, ...patch, id } : { ...patch, id };
    const target = _configTarget();
    const document = connectDocumentContext();
    const response = await _gatewayFetch(`${target.baseUrl}/config/interfaces/${id}`, {
      method: 'PUT', body: JSON.stringify(body),
    });
    if (!response.ok) {
      const failure = await response.clone().json().catch(() => null) as { code?: string } | null;
      const message = await _errorMessage(response);
      if (failure?.code === 'persist-failed') return persistFailure(message, target, document);
      throw new Error(message);
    }
    _writeObserver?.accepted(id);
    // Refresh from server
    await fetchInterfaces();
  } catch (err) {
    // plan-2404 Phase 6: switching on a second source with the same signal names is refused by CONNECT;
    // the Problems panel names both interfaces and the names (the dialog still shows the error).
    if (err instanceof ConnectConfigOpsRejectedError) {
      _writeObserver?.rejected(id, err.errors, _store.getSnapshot().serverUrl);
    }
    console.error('[connect-store] Failed to update interface:', err);
    throw err;
  }
}

/**
 * Remove an interface via REST API. Deleting is decided by CONNECT alone (Thomas 2026-11-17: it must
 * always work, with or without a project document), so this request skips the WEB-side refusal gates
 * of `connectRestFetch` (no active configuration, foreign configuration). It keeps the API key, the
 * usage gate and the document lease header, so a gateway that requires the lease still gets it and
 * its own refusal (409) is reported as the error. Written out here, in the lazy ops chunk, so the
 * eagerly loaded REST wrapper does not grow.
 */
export async function removeInterface(id: string): Promise<Response> {
  if (needsTermsForAction() && !await requireTermsForAction('Remove CONNECT interface')) throw new Error(TERMS_REFUSAL);
  try {
    if (isUsageLocked()) await whenUsageGranted();
    const headers = connectRestHeaders({ method: 'DELETE' });
    const lease = getConnectLease().leaseId;
    if (lease) headers.set('X-Connect-Lease', lease);
    const done = connectMutationStarted();
    let response: Response;
    try {
      response = await fetch(`${_store.getSnapshot().serverUrl}/config/interfaces/${encodeURIComponent(id)}`, { method: 'DELETE', headers });
    } finally { done(); }
    if (!response.ok) throw new Error(await _errorMessage(response));
    _writeObserver?.accepted(id); // plan-2404 P6: the refused interface is gone, so is its conflict
    _store.set(prev => {
      const interfaces = prev.interfaces.filter(i => i.id !== id);
      const cleared = prev.activeInterfaceId === id;
      return {
        ...prev,
        interfaces,
        activeInterfaceId: cleared ? null : prev.activeInterfaceId,
        discoveredSignals: cleared ? [] : prev.discoveredSignals,
      };
    });
    return response;
  } catch (err) {
    console.error('[connect-store] Failed to remove interface:', err);
    throw err;
  }
}

export async function fetchMirrors(): Promise<ConnectMirrorRule[]> {
  return _fetchJson<ConnectMirrorRule[]>('/config/mirrors');
}

/** Replace ALL mirror rules. The gateway validates (sink types, patterns) and returns 400 with details on invalid rules. */
export async function putMirrors(mirrors: ConnectMirrorRule[]): Promise<void> {
  if (needsTermsForAction() && !await requireTermsForAction('Change CONNECT mirrors')) throw new Error(TERMS_REFUSAL);
  // plan-2025 F10 (matrix B7): the difference to the shown list as mirror.* ops, addressed by rule id.
  const ops = mirrorOpsFor(_connectState._bridges.mirrors, mirrors);
  if (ops && (ops.length === 0 || await _runConfigOps(ops, 'bridges'))) return;
  await _fetchJson<{ success: boolean }>('/config/mirrors', {
    method: 'PUT',
    body: JSON.stringify(mirrors),
  });
  _setBridgesLocal({ mirrors: [...mirrors] });
}

export async function fetchMappings(): Promise<ConnectSignalMapping[]> {
  return _fetchJson<ConnectSignalMapping[]>('/config/mappings');
}

/** Replace ALL signal mappings (validated by the gateway). */
export async function putMappings(mappings: ConnectSignalMapping[]): Promise<void> {
  if (needsTermsForAction() && !await requireTermsForAction('Change CONNECT mappings')) throw new Error(TERMS_REFUSAL);
  // plan-2025 F10 (matrix B7): the difference to the shown list as mapping.* ops, keyed by (source, dest).
  const ops = mappingOpsFor(_connectState._bridges.mappings, mappings);
  if (ops && (ops.length === 0 || await _runConfigOps(ops, 'bridges'))) return;
  await _fetchJson<{ success: boolean }>('/config/mappings', {
    method: 'PUT',
    body: JSON.stringify(mappings),
  });
  _setBridgesLocal({ mappings: [...mappings] });
}

/** (Re)load mirrors + mappings from the gateway. Concurrent calls share one request. */
export function reloadConnectBridges(): Promise<void> {
  if (_connectState._bridgesInFlight) return _connectState._bridgesInFlight;
  const generation = _connectState._bridgesGeneration;
  // Shared writer sequence (plan-2024): an answer older than the last bridge write lands as a no-op.
  const seq = ++_connectState._configSeq;
  const target = _configTarget();
  const current = (): boolean => generation === _connectState._bridgesGeneration && _isConfigTarget(target);
  const request = fetchBridgesResult()
    .then((res) => {
      if (res.kind !== 'ok') throw new Error(res.kind);
      if (!current()) return;
      // plan-2025 F1: the revision travels with the bridges — the base of the next bridge write.
      _commitBridges(seq, { mirrors: res.value.mirrors, mappings: res.value.mappings, supported: true }, res.revision ?? null);
    })
    .catch(() => {
      // Older gateway without the endpoints - the bridges UI hides itself.
      if (!current()) return;
      _commitBridges(seq, { mirrors: null, mappings: null, supported: false });
    })
    .finally(() => { if (_connectState._bridgesInFlight === request) _connectState._bridgesInFlight = null; });
  _connectState._bridgesInFlight = request;
  return request;
}

async function _loadJsonResult<T>(path: string, opts?: ConfigLoadOptions): Promise<ConfigLoadResult<T>> {
  const baseUrl = opts?.baseUrl ?? _store.getSnapshot().serverUrl;
  try {
    const resp = await connectRestFetch(`${baseUrl}${path}`, opts?.signal ? { signal: opts.signal } : undefined);
    if (resp.status === 404) return { kind: 'unsupported' };
    if (!resp.ok) return { kind: 'transient-error', message: await _errorMessage(resp) };
    const value = await _readGatewayJson<T>(resp, baseUrl);
    const revision = readConfigRevision(resp);
    return revision ? { kind: 'ok', value, revision } : { kind: 'ok', value };
  } catch (err) {
    return { kind: 'transient-error', message: err instanceof Error ? err.message : String(err) };
  }
}

/** Interfaces with a result instead of a swallowed error; writes nothing to the store (plan-2024 F2a). */
export async function fetchInterfacesResult(opts?: ConfigLoadOptions): Promise<ConfigLoadResult<ConnectInterface[]>> {
  const res = await _loadJsonResult<ConnectInterface[]>('/config/interfaces', opts);
  if (res.kind !== 'ok') return res;
  if (!Array.isArray(res.value)) return { kind: 'transient-error', message: 'Expected CONNECT interface list' };
  const value = res.value.map(normalizeConnectInterface);
  return res.revision ? { kind: 'ok', value, revision: res.revision } : { kind: 'ok', value };
}

/** Mirrors + mappings with a result; `unsupported` only when an endpoint answers 404. Writes nothing. */
export async function fetchBridgesResult(opts?: ConfigLoadOptions): Promise<
  ConfigLoadResult<{ mirrors: ConnectMirrorRule[]; mappings: ConnectSignalMapping[] }>
> {
  const [mirrors, mappings] = await Promise.all([
    _loadJsonResult<ConnectMirrorRule[]>('/config/mirrors', opts),
    _loadJsonResult<ConnectSignalMapping[]>('/config/mappings', opts),
  ]);
  if (mirrors.kind === 'transient-error') return mirrors;
  if (mappings.kind === 'transient-error') return mappings;
  if (mirrors.kind === 'unsupported' || mappings.kind === 'unsupported') return { kind: 'unsupported' };
  if (!Array.isArray(mirrors.value) || !Array.isArray(mappings.value)) {
    return { kind: 'transient-error', message: 'Expected CONNECT mirror and mapping lists' };
  }
  const value = { mirrors: mirrors.value, mappings: mappings.value };
  // The OLDER of the two reads is the base: a bridge write must not claim a state it did not see.
  const revision = _olderRevision(mirrors.revision, mappings.revision);
  return revision ? { kind: 'ok', value, revision } : { kind: 'ok', value };
}

/** One round: interfaces + bridges, all-or-nothing. */
async function _loadConfigRound(seq: number, opts: ConfigLoadOptions): Promise<LoadedConfig | null> {
  const [ifaces, bridges] = await Promise.all([fetchInterfacesResult(opts), fetchBridgesResult(opts)]);
  if (ifaces.kind === 'transient-error' || bridges.kind === 'transient-error') return null;
  return {
    seq,
    interfaces: ifaces.kind === 'ok' ? ifaces.value : null,
    interfacesRevision: ifaces.kind === 'ok' ? ifaces.revision ?? null : null,
    bridgesRevision: bridges.kind === 'ok' ? bridges.revision ?? null : null,
    bridges: bridges.kind === 'ok'
      ? { mirrors: bridges.value.mirrors, mappings: bridges.value.mappings, supported: true }
      : { mirrors: null, mappings: null, supported: false },
  };
}

export async function _runConfigRefresh(): Promise<void> {
  const epoch = _connectState._configEpoch;
  const owns = (): boolean => epoch === _connectState._configEpoch;
  _connectState._configRunningEpoch = epoch;
  let gaveUp = false;
  try {
    let attempt = 0;
    while (owns() && (_connectState._configWanted || _connectState._configForce)) {
      if (_store.getSnapshot().state !== 'connected') { _connectState._configWanted = null; _connectState._configForce = false; break; }
      const baseUrl = _store.getSnapshot().serverUrl;
      const demand = _connectState._configWanted;
      const forced = _connectState._configForce;
      _connectState._configWanted = null;
      _connectState._configForce = false;

      _connectState._interfacesLoaded = false;
      const seq = ++_connectState._configSeq;
      const abort = new AbortController();
      _connectState._configAbort = abort;
      const target = _configTarget();
      const loaded = await _loadConfigRound(seq, { signal: abort.signal, baseUrl });
      if (_connectState._configAbort === abort) _connectState._configAbort = null;
      // Reset, disconnect or a different gateway meanwhile: nothing may be written, the loop ends.
      if (!owns()) break;
      if (!_isConfigTarget(target)) continue;

      if (loaded) {
        attempt = 0;
        if (!_offerLoadedConfig(loaded)) {
          // A writer that started later already wrote a part: this answer is older than the cache.
          // Load once more, so the demand is settled by an answer at least as new as every write.
          _connectState._configWanted = _mergeDemand(demand, _connectState._configWanted);
          _connectState._configForce = _connectState._configForce || forced;
          continue;
        }
        _connectState._configRefreshCount++;
        if (demand) {
          _connectState._configInstance = demand.instance;
          _connectState._configApplied = demand.revision;
        }
        continue;
      }

      // Transient failure: the last valid cache stays and the demand stays open.
      _connectState._configWanted = _mergeDemand(demand, _connectState._configWanted);
      _connectState._configForce = _connectState._configForce || forced;
      if (attempt >= _connectState._configRetryDelays.length) {
        console.warn('[connect-store] config refresh failed; waiting for the next push');
        gaveUp = true;
        break;
      }
      await _configRetryWait(_connectState._configRetryDelays[attempt++]);
    }
  } finally {
    if (_connectState._configRunningEpoch === epoch) _connectState._configRunningEpoch = -1;
  }
  // A demand that arrived between the last loop check and the flag reset must not be lost.
  if (owns() && !gaveUp && (_connectState._configWanted || _connectState._configForce)) _kickConfigRefresh();
}

export async function fetchProfiles(): Promise<ConnectProfileList> {
  const res = await _fetchJson<ConnectProfileList>('/config/profiles');
  // An older gateway answers without the new fields; normalising here keeps every caller from
  // having to know which generation it is talking to.
  return {
    active: res.active ?? null,
    projectScoped: res.projectScoped ?? false,
    profiles: (res.profiles ?? []).map((p) => ({ ...p, documents: p.documents ?? [] })),
  };
}

/** Snapshot the CURRENT live config as a (new or overwritten) profile, optionally bound to a model. */
export async function saveProfile(name: string, model?: string): Promise<void> {
  if (needsTermsForAction() && !await requireTermsForAction('Save CONNECT profile')) throw new Error(TERMS_REFUSAL);
  await _fetchJson<{ success: boolean }>('/config/profiles', {
    method: 'POST',
    body: JSON.stringify({ name, model: model || null }),
  });
}

/** Rename a profile and/or change its model binding (does not touch the snapshot). */
export async function updateProfile(name: string, patch: { name?: string; model?: string | null }): Promise<void> {
  if (needsTermsForAction() && !await requireTermsForAction('Update CONNECT profile')) throw new Error(TERMS_REFUSAL);
  await _fetchJson<{ success: boolean }>(`/config/profiles/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
}

export async function deleteProfile(name: string): Promise<void> {
  if (needsTermsForAction() && !await requireTermsForAction('Delete CONNECT profile')) throw new Error(TERMS_REFUSAL);
  await _fetchJson<{ success: boolean }>(`/config/profiles/${encodeURIComponent(name)}`, { method: 'DELETE' });
}

/** Activate a profile (lossless — the live set is written back into the previous profile first),
 *  then refresh the interface list so the UI shows the swapped set. */
export async function activateProfile(name: string): Promise<void> {
  if (needsTermsForAction() && !await requireTermsForAction('Activate CONNECT profile')) throw new Error(TERMS_REFUSAL);
  await _fetchJson<{ success: boolean }>(`/config/profiles/${encodeURIComponent(name)}/activate`, { method: 'POST' });
  await fetchInterfaces();
  await fetchStatus();
  // The profile swapped the whole config, bridges included (plan-566 R2-1).
  void reloadConnectBridges();
}

/** The model the gateway HMI currently auto-loads (e.g. "models/CellA.glb"), or null. */
export async function fetchActiveModel(): Promise<string | null> {
  const res = await _fetchJson<{ model: string | null }>('/model');
  return res.model ?? null;
}

/**
 * Fetch recent gateway log entries. Pass the previous `latest` as `since` for
 * incremental polling (only entries newer than `since` are returned). `level`
 * is the minimum level (e.g. "Debug" | "Warning" | "Error"); `iface` restricts
 * to one interface. `interfaces` lists all interface names seen in the buffer.
 */
export async function fetchLogs(
  since: number,
  count = 500,
  level?: string,
  iface?: string,
): Promise<{ latest: number; interfaces?: string[]; entries: ConnectLogEntry[] }> {
  const params = new URLSearchParams({ since: String(since), count: String(count) });
  if (level) params.set('level', level);
  if (iface) params.set('iface', iface);
  return _fetchJson<{ latest: number; interfaces?: string[]; entries: ConnectLogEntry[] }>(`/logs?${params.toString()}`);
}

/**
 * Tell the gateway which document is open, and let it re-read the project.
 *
 * A trigger, not a data channel: the body names an identity and nothing else,
 * and every value that matters is read from disk on the other side.
 *
 * ## Nothing here throws
 *
 * 404 (older gateway), a `text/html` 200 (a web server on the configured port),
 * 401 (no key configured yet) and 503 (`CONFIG_BUSY`) are all reported as
 * outcomes, because none of them is a reason to fail the manifest write this
 * call is trailing (F9, F12). A network failure is the same.
 */
export async function postActiveDocument(
  request: ConnectActiveDocumentRequest,
): Promise<ConnectActiveDocumentOutcome> {
  const baseUrl = _store.getSnapshot().serverUrl;
  let resp: Response;
  try {
    resp = await connectRestFetch(`${baseUrl}${ACTIVE_DOCUMENT_ROUTE}`, {
      method: 'POST',
      body: JSON.stringify({
        projectId: request.projectId,
        id: request.id,
        path: request.path ?? null,
        force: request.force ?? false,
      }),
    });
  } catch (e) {
    return { kind: 'error', message: e instanceof Error ? e.message : String(e) };
  }

  if (resp.status === 404) {
    return { kind: 'unsupported', reason: 'This gateway is older than the active-document endpoint.' };
  }
  if (resp.status === 401 || resp.status === 403) {
    return { kind: 'error', message: `The gateway refused the call (HTTP ${resp.status}).` };
  }

  let body: Record<string, unknown>;
  try {
    body = await _readGatewayJson<Record<string, unknown>>(resp, baseUrl);
  } catch (e) {
    // A non-JSON body on THIS route means whatever answered is not a gateway.
    // Treating it as "unsupported" rather than as an error is what keeps a
    // bare-Vite dev session from reporting a failure once per write.
    if (e instanceof NonGatewayResponseError) return { kind: 'unsupported', reason: e.message };
    return { kind: 'error', message: e instanceof Error ? e.message : String(e) };
  }

  if (resp.status === 409) {
    const code = typeof body.code === 'string' ? body.code
      : typeof body.error === 'string' ? body.error : '';
    // NO_PROJECT is the projectless gateway — the supported standard install,
    // not a fault. PROJECT_MISMATCH is a real disagreement and must be seen (F6).
    if (code === 'PROJECT_MISMATCH') {
      return {
        kind: 'mismatch',
        servedProject: typeof body.servedProject === 'string' ? body.servedProject : null,
        message: typeof body.message === 'string'
          ? body.message
          : 'This gateway serves a different project than the one this page has open.',
      };
    }
    return { kind: 'unsupported', reason: code || 'This gateway serves no project.' };
  }
  if (!resp.ok) {
    const message = typeof body.message === 'string' ? body.message
      : typeof body.error === 'string' ? body.error
        : `HTTP ${resp.status}: ${resp.statusText}`;
    return { kind: 'error', message };
  }

  const pending = body.pending as Record<string, unknown> | null | undefined;
  return {
    kind: 'ok',
    result: {
      activeProfile: typeof body.activeProfile === 'string' ? body.activeProfile : null,
      connectRef: typeof body.connectRef === 'string' ? body.connectRef : null,
      created: typeof body.created === 'string' ? body.created : null,
      reloaded: body.reloaded === true,
      pending: pending && typeof pending.profile === 'string'
        ? {
          profile: pending.profile,
          connectRef: typeof pending.connectRef === 'string' ? pending.connectRef : '',
          connectedInterfaces: Array.isArray(pending.connectedInterfaces)
            ? (pending.connectedInterfaces as unknown[]).filter((s): s is string => typeof s === 'string')
            : [],
        }
        : null,
      activationError: typeof body.activationError === 'string' ? body.activationError : null,
    },
  };
}

export async function _sendActiveDocument(opts: { force?: boolean }): Promise<void> {
  if (!_mayNotifyConnect()) return;
  const identity = _activeDocumentIdentity();
  const generation = _activeDocumentGuard.next();
  const outcome = await postActiveDocument({ ...identity, force: opts.force ?? false });
  // An answer that a newer notify has already overtaken describes a state that
  // is no longer the one on disk — applying it would undo the newer one.
  if (!_activeDocumentGuard.isCurrent(generation)) return;

  if (outcome.kind === 'unsupported') {
    _connectState._activeDocumentUnsupported = true;
    return;
  }
  if (outcome.kind === 'error') {
    console.info('[connect] active-document notify did not reach the gateway:', outcome.message);
    return;
  }
  if (outcome.kind === 'mismatch') {
    _activeDocStore.set({ pending: null, confirming: false, mismatch: outcome.message });
    return;
  }

  const result = outcome.result;
  _activeDocStore.set({
    mismatch: null,
    confirming: false,
    pending: result.pending ? { ...result.pending, documentId: identity.id } : null,
  });
  if (result.activeProfile !== undefined) {
    _store.set({ activeProfile: result.activeProfile });
  }
  if (result.activationError) {
    console.warn(
      `[connect] the configuration bound to the open document was not activated: ${result.activationError}`);
  }
  if (result.created) await _writeBackCreatedRef(identity.id, result.created);
}

/**
 * Answer a `created` by writing `documents[].connectRef` — CONNECT may not
 * write `project.json` itself (plan-718 F1/R1, plan-725 §2.6).
 *
 * A failure here is REPORTED, never swallowed: the file exists on disk and
 * nothing points at it, and an operator who is not told has no way to tell that
 * configuration apart from one they created by hand and forgot to bind.
 */
async function _writeBackCreatedRef(documentId: string | null, created: string): Promise<void> {
  if (!documentId) {
    _activeDocStore.set({
      writeBackError:
        `CONNECT created "${created}", but no open document could take the binding — bind it by hand.`,
    });
    return;
  }
  _connectState._writingBackCreatedRef = true;
  try {
    await getProjectStore().setDocumentConnectRef(documentId, created);
    _activeDocStore.set({ writeBackError: null });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    _activeDocStore.set({
      writeBackError: `CONNECT created "${created}", but the binding could not be saved: ${why}`,
    });
  } finally {
    _connectState._writingBackCreatedRef = false;
  }
}
/** A handshake can advertise leases on gateways whose health/status predate capability reporting. */
export async function detectConnectDocumentLease(): Promise<void> {
  const url = getConnectSnapshot().serverUrl;
  if (getConnectLease().supported) return;
  const profiles = await fetchProfiles();
  if (url !== getConnectSnapshot().serverUrl) return;
  configureDocumentLease(true, profiles.projectScoped === true);
  _kickConnectFile();
}
export function _kickConnectFile(): void {
  if (usesDocumentLease() && connectAutoIntegrationSuppressed()) return;
  const { state, serverUrl } = _store.getSnapshot();
  const id = _activeDocumentIdentity().id;
  if (!id && !getConnectLease().leaseId && !_connectState._fileSync?.getLinkedConnectFile()) return;
  if (state !== 'connected' || (!_connectState._fileSync && !usesDocumentLease() && !getProjectStore().getSnapshot().documents.find(d => d.id === id)?.connectRef)) return;
  void (async () => {
    if (!_connectState._fileSync) {
      if (_connectState._scoped?.url !== serverUrl) _connectState._scoped = { url: serverUrl, v: (await fetchProfiles()).projectScoped === true };
      if (_connectState._scoped.v) return;
      _connectState._fileSync = await import('./connect-file-sync');
    }
    await _connectState._fileSync.syncConnectFileToContext();
  })().catch((e) => console.warn('[connect] project-file sync:', e));
}

/** Repeat the held-back switch with `force: true` — the hero card's confirm (F13). */
export async function confirmPendingActivation(): Promise<void> {
  if (!_activeDocStore.getSnapshot().pending) return;
  _activeDocStore.set({ confirming: true });
  _activeDocumentDebounce.cancel();
  await _sendActiveDocument({ force: true });
  _activeDocStore.set({ confirming: false });
}


// Register before any public operation can run, including through a direct ops import.
setConnectFolderDocumentProvider(includeService => {
  // An off-target service document is still open, but only file sync can lease the start target (E1).
  if ((!includeService && viewerService.sessionId) || !connectAutoIntegrationSuppressed()) return null;
  const { projectId, id } = _activeDocumentIdentity();
  return id ? { projectId, documentId: id } : null;
});
setConnectRestHooks({ connectRestFetch, _store, _connectState, NonGatewayResponseError, humanizeConnectError });
setConnectOpsHooks({ ensureInterfaceTypes, reloadConnectBridges, _kickConnectFile, _runConfigRefresh, _sendActiveDocument });
