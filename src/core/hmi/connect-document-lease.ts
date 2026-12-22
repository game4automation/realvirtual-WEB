// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { bootSkips, isFollowerModeActive } from '../engine/rv-follower-flag';
import { connectRiskMessage } from '../../interfaces/connect-risk-reason';
import { createStore } from './create-store';
import { acquireConnectWriteSeat } from './connect-write-seat';

export interface ConnectDocumentKey { projectId: string | null; documentId: string }
export interface ConnectLeaseResult {
  type: 'lease_result'; requestId: string; ok: boolean; leaseId?: string;
  webDocument?: ConnectDocumentKey | null; reason?: string; holder?: string; since?: string;
  configDocument?: ConnectDocumentKey | null;
}
export type LeaseRequest =
  | { type: 'lease_activate'; projectId: string | null; documentId: string }
  | { type: 'lease_release'; leaseId: string };
export type LeaseTransport = (request: LeaseRequest) => Promise<ConnectLeaseResult>;

export const LEASE_HELD_ELSEWHERE = 'CONNECT is controlled by another browser session.';
export const CONNECT_LEASE_RETRY_INTERVAL_MS = 10_000;
export const NO_DOCUMENT_CONFIG = 'No CONNECT configuration is active for this model.';
export const LEASE_STOP_FAILED = 'The previous configuration could not be stopped. This model is not connected.';
export const GATEWAY_ONLY_CONFIG = 'Stored only on this CONNECT gateway. Not saved in the project.';
export const HOST_CONFIG = 'Configuration: CONNECT gateway (not from this project)';

const state = createStore({ supported: false, projectScoped: false, leaseId: null as string | null,
  document: null as ConnectDocumentKey | null, webDocument: null as ConnectDocumentKey | null,
  refusedDocument: null as ConnectDocumentKey | null, refusal: null as string | null,
  refusedConfig: null as ConnectDocumentKey | null,
  holder: null as string | null, since: null as string | null,
  switching: false, error: null as string | null });
export function noteConnectLeaseHolder(holder?: string, since?: string): void {
  state.set({ holder: holder ?? null, since: since ?? null });
}
export const getConnectLease = state.getSnapshot;
export const subscribeConnectLease = state.subscribe;
export const sameConnectDocument = (a: ConnectDocumentKey | null, b: ConnectDocumentKey | null): boolean =>
  a === b || (!!a && !!b && a.projectId === b.projectId && a.documentId === b.documentId);
export const usesDocumentLease = (): boolean => state.getSnapshot().supported && !state.getSnapshot().projectScoped;

// E13 suppresses file sync and registration. The live socket leases the open
// document independently, using the same ownership and refusal paths as other tabs.
let folderDocument: (includeService?: boolean) => ConnectDocumentKey | null = () => null;
export function setConnectFolderDocumentProvider(provider: typeof folderDocument): void {
  folderDocument = provider;
}
export function syncConnectFolderLease(next = folderDocument()): Promise<void> | undefined {
  if (!usesDocumentLease() || !transport) return;
  if (!sameConnectDocument(next, desired)) return transitionConnectDocument(next);
}

/**
 * No project document is open (a model loaded by URL or file drop): there is nothing to lease. A host
 * configuration keeps today's behaviour; a WEB configuration of a document stays inactive.
 */
function _withoutDocument(): boolean {
  const s = state.getSnapshot();
  return !desired && !s.document && !s.leaseId && !s.switching && !s.error && !folderDocument(true);
}
export function connectModelValuesAllowed(): boolean {
  if (isFollowerModeActive()) return false;
  const s = state.getSnapshot();
  if (usesDocumentLease() && _withoutDocument()) return !s.webDocument;
  return !usesDocumentLease() || (!!s.leaseId && !s.switching && !s.error
    && (!s.webDocument || sameConnectDocument(s.document, s.webDocument)));
}
/** A refused tab can read only while CONNECT reports the same document. */
export function connectModelValuesReadable(): boolean {
  if (isFollowerModeActive()) return true;
  const s = state.getSnapshot();
  return connectModelValuesAllowed() || ((s.refusal === 'held-by-other' || s.refusal === 'seat')
    && !s.switching && sameConnectDocument(s.document, desired) && !!s.document
    && sameConnectDocument(s.refusedDocument, s.webDocument)
    && sameConnectDocument(s.document, s.webDocument));
}
/** Takeover transfers ownership on the current socket, without releasing the displaced lease. */
export function adoptConnectDocumentLease(leaseId: string, document: ConnectDocumentKey, webDocument: ConnectDocumentKey | null): void {
  if (bootSkips('connect-lease')) return;
  clearLeaseRetry();
  owner = transport;
  desired = document;
  context++;
  state.set({ leaseId, document, webDocument, switching: false, error: null, refusal: null, refusedDocument: null, refusedConfig: null, holder: null, since: null });
}
/** A displaced owner retains the same-document read path, but cannot release the new owner's lease. */
export function revokeConnectDocumentLease(): void {
  if (!state.getSnapshot().leaseId) return;
  owner = null;
  context++;
  const s = state.getSnapshot();
  state.set({ leaseId: null, switching: false, error: LEASE_HELD_ELSEWHERE,
    refusal: null, refusedDocument: null, refusedConfig: null });
  // The takeover may have changed documents. Ask CONNECT before admitting any reads.
  if (s.document) void retryConnectDocumentLease();
}
/** Another browser session holds the lease for this tab's document; `connect.writeSeatTakeover` can take it over. */
export function connectLeaseHeldElsewhere(): boolean {
  const s = state.getSnapshot();
  return usesDocumentLease() && !s.leaseId && !!s.document && s.error === LEASE_HELD_ELSEWHERE;
}
export function connectLeaseReason(): string | null {
  const s = state.getSnapshot();
  if (connectLeaseHeldElsewhere() && s.refusedConfig && !connectModelValuesReadable()) return NO_DOCUMENT_CONFIG;
  return usesDocumentLease() ? s.error ?? (connectModelValuesAllowed() ? null : NO_DOCUMENT_CONFIG) : null;
}
export function configureDocumentLease(supported: boolean, projectScoped = false): void {
  state.set({ supported, projectScoped });
}
export function setConnectWebDocument(webDocument: ConnectDocumentKey | null): void { state.set({ webDocument }); }
/** CONNECT announces configuration changes before sending any values from the new document. */
export function announceConnectDocument(webDocument: ConnectDocumentKey | null): void {
  const s = state.getSnapshot();
  if (!usesDocumentLease() || (s.leaseId && !folderDocument())) return;
  // An announcement names the new holder's document. With an explicit configuration,
  // wait for a matching announcement or a fresh refusal before reading a different model.
  const reader = s.refusal === 'held-by-other' || s.refusal === 'seat' || s.error === LEASE_HELD_ELSEWHERE;
  const refusedDocument = s.refusedConfig ?? webDocument;
  if (!sameConnectDocument(s.webDocument, webDocument)
    || (reader && (!s.refusal || !sameConnectDocument(s.refusedDocument, refusedDocument)))) {
    state.set({ webDocument,
      ...(reader ? { refusal: s.refusal ?? 'held-by-other', refusedDocument } : {}) });
  }
  if (desired) scheduleLeaseRetry(desired, lifecycle);
}
export function markConnectDocumentOwned(): void { state.set({ webDocument: state.getSnapshot().document }); }

let transport: LeaseTransport | null = null;
let owner: LeaseTransport | null = null;
let transportReady: Array<() => void> = [];
let queue: Promise<void> = Promise.resolve();
let desired: ConnectDocumentKey | null = null;
let context = 0;
let lifecycle = 0;
let socketEpoch = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let writes = 0;
const idle: Array<() => void> = [];
let beforeRelease: () => Promise<unknown> = async () => {};
export function setConnectBeforeLeaseRelease(fn: () => Promise<unknown>): void { beforeRelease = fn; }
export function setConnectLeaseTransport(next: LeaseTransport | null): void {
  transport = next;
  if (next) transportReady.splice(0).forEach(fn => fn());
}
export function connectLeaseSocketOpened(opened: LeaseTransport): void {
  setConnectLeaseTransport(opened);
  const s = state.getSnapshot();
  const folder = folderDocument();
  if (folder || (s.document && !s.leaseId)) void transitionConnectDocument(folder ?? s.document);
}
export function connectLeaseSocketClosed(closed: LeaseTransport): void {
  if (transport !== closed && owner !== closed) return;
  clearLeaseRetry();
  socketEpoch++;
  if (transport === closed) transport = null;
  if (owner === closed) owner = null;
  context++;
  // Closing the session releases its server lease, including after a failed stop. Clear
  // LEASE_STOP_FAILED as well as activation errors so a new socket can activate afresh.
  state.set({ leaseId: null, switching: true, error: null, refusal: null, refusedDocument: null, refusedConfig: null, holder: null, since: null });
}

function clearLeaseRetry(): void {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
}

function scheduleLeaseRetry(document: ConnectDocumentKey, session: number): void {
  if (retryTimer !== null || session !== lifecycle || !transport || !usesDocumentLease()
    || !sameConnectDocument(document, desired) || state.getSnapshot().error !== LEASE_HELD_ELSEWHERE) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (session !== lifecycle || !sameConnectDocument(document, desired)
      || state.getSnapshot().error !== LEASE_HELD_ELSEWHERE || !usesDocumentLease()) return;
    void retryConnectDocumentLease();
  }, CONNECT_LEASE_RETRY_INTERVAL_MS);
}

/** A lifecycle retry uses the desired document and the existing lease transport. */
export function retryConnectDocumentLease(): Promise<void> {
  clearLeaseRetry();
  if (!desired || !transport) return Promise.resolve();
  if (state.getSnapshot().error === LEASE_HELD_ELSEWHERE) state.set({ error: null });
  return transitionConnectDocument(desired);
}
/** Synchronous invalidation happens before any flush or asynchronous module load. */
export function blockConnectDocumentValues(): void {
  if (!usesDocumentLease()) return;
  context++;
  state.set({ switching: true, refusal: null, refusedDocument: null, refusedConfig: null });
}
export const connectDocumentContext = (): number => context;
export function connectMutationStarted(): () => void {
  writes++;
  return () => { if (--writes === 0) idle.splice(0).forEach(fn => fn()); };
}
async function waitForWrites(): Promise<void> {
  if (!writes) return;
  await new Promise<void>(resolve => {
    const finish = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(finish, 3000);
    idle.push(finish);
  });
}
export function connectMutationRefusal(): string | null {
  if (!usesDocumentLease()) return null;
  const s = state.getSnapshot();
  if (_withoutDocument()) return s.webDocument ? NO_DOCUMENT_CONFIG : null;
  return s.error ?? (s.switching || !s.leaseId ? NO_DOCUMENT_CONFIG : null);
}
/**
 * An EDIT of the gateway configuration while it belongs to another document (the lease is ours,
 * the configuration is not): refused, like the values (`connectModelValuesAllowed`). Replacing the
 * whole configuration (`PUT /config`: load a file, prepare a new one) is how ownership changes and
 * stays allowed. Before (nighttest 2026-11-08) `connect.allowWrites` on model B switched the
 * write-to-PLC gate of model A's interface, and A's file never learned of it.
 */
export function connectForeignConfigRefusal(): string | null {
  if (!usesDocumentLease()) return null;
  const s = state.getSnapshot();
  return s.webDocument && s.document && !sameConnectDocument(s.webDocument, s.document) ? NO_DOCUMENT_CONFIG : null;
}

async function releaseLease(socket: LeaseTransport, leaseId: string): Promise<boolean> {
  try { return (await socket({ type: 'lease_release', leaseId })).ok; }
  catch { return false; }
}

/** Serialize stop/activate on the existing socket; the old owner always releases its own lease. */
export function transitionConnectDocument(next: ConnectDocumentKey | null): Promise<void> {
  if (bootSkips('connect-lease')) return Promise.resolve();
  const session = lifecycle;
  if (!sameConnectDocument(next, desired)) clearLeaseRetry();
  desired = next;
  if (!usesDocumentLease()) return Promise.resolve();
  const s = state.getSnapshot();
  if (!sameConnectDocument(next, s.document) || (!s.leaseId && !connectModelValuesReadable())) blockConnectDocumentValues();
  const run = queue.then(async () => {
    if (session !== lifecycle) return;
    const releaseEpoch = socketEpoch;
    let current = state.getSnapshot();
    if (current.error === LEASE_STOP_FAILED) return;
    if (current.error === LEASE_HELD_ELSEWHERE && sameConnectDocument(next, current.document)) {
      if (next) scheduleLeaseRetry(next, session);
      return;
    }
    if (current.leaseId && !sameConnectDocument(next, current.document)) {
      await waitForWrites();
      try { await beforeRelease(); } catch { /* Saving cannot prevent stopping. */ }
      if (session !== lifecycle) return;
      const released = await releaseLease(owner!, current.leaseId);
      if (session !== lifecycle || releaseEpoch !== socketEpoch) return;
      if (!released) { state.set({ error: LEASE_STOP_FAILED }); return; }
      owner = null;
      state.set({ leaseId: null, document: null });
    }
    if (!sameConnectDocument(next, desired)) return;
    current = state.getSnapshot();
    if (!next) { state.set({ switching: false }); return; }
    if (current.leaseId && sameConnectDocument(next, current.document)) {
      state.set({ switching: false }); return;
    }
    if (!transport) await new Promise<void>(resolve => {
      const finish = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(finish, 5000);
      transportReady.push(finish);
    });
    if (session !== lifecycle || !transport || !sameConnectDocument(next, desired)) return;
    const activating = transport;
    const activationEpoch = socketEpoch;
    const activationContext = context;
    const isCurrent = () => session === lifecycle && activationEpoch === socketEpoch
      && activating === transport && activationContext === context;
    let result: ConnectLeaseResult;
    try {
      result = await activating({ type: 'lease_activate', ...next });
    } catch {
      if (isCurrent()) {
        state.set({ error: 'CONNECT could not activate this model.', leaseId: null, document: next });
      }
      return;
    }
    if (!isCurrent()) return;
    if (!result.ok && connectRiskMessage(result.reason)) {
      state.set({ switching: false, error: connectRiskMessage(result.reason) });
      return;
    }
    if (!result.ok || !result.leaseId) {
      const held = result.reason === 'held-by-other' || result.reason === 'seat';
      // Older gateways and unbound host configurations keep the same-holder read path.
      const refusedConfig = held ? result.configDocument ?? null : null;
      const webDocument = refusedConfig ?? result.webDocument ?? null;
      state.set({ leaseId: null, document: next, switching: false, webDocument,
        refusal: result.reason ?? null, refusedDocument: webDocument, refusedConfig,
        holder: held ? result.holder ?? null : null, since: held ? result.since ?? null : null,
        error: held ? LEASE_HELD_ELSEWHERE : `CONNECT could not activate this model (${result.reason ?? 'invalid'}).` });
      if (held) scheduleLeaseRetry(next, session);
      return;
    }
    clearLeaseRetry();
    const webDocument = result.webDocument ?? null;
    let leaseId: string | null = result.leaseId;
    if (webDocument && !sameConnectDocument(next, webDocument) && folderDocument()) {
      // E13 cannot replace another document's configuration. Never publish this grant.
      state.set({ switching: true });
      const released = await releaseLease(activating, leaseId);
      if (!isCurrent()) return;
      if (!released) { state.set({ error: LEASE_STOP_FAILED }); return; }
      leaseId = null;
    } else {
      owner = activating;
      acquireConnectWriteSeat();
    }
    state.set({ leaseId, document: next, webDocument,
      switching: !sameConnectDocument(next, desired), error: null, refusal: null, refusedDocument: null, refusedConfig: null, holder: null, since: null });
  });
  queue = run.catch(() => {});
  return run;
}

export function resetConnectDocumentLease(): void {
  clearLeaseRetry();
  lifecycle++;
  context++;
  desired = null; owner = null; transport = null; queue = Promise.resolve();
  state.set({ supported: false, projectScoped: false, leaseId: null, document: null,
    webDocument: null, switching: false, error: null, refusal: null, refusedDocument: null, refusedConfig: null, holder: null, since: null });
}
