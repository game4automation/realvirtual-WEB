// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * connect-file-sync — WEB owns the model's CONNECT file, CONNECT is the runtime (plan-2284 §2.3–2.4).
 *
 * Loaded on demand (contract-tier-boundary R7, bundle guard): `connect-store` imports it only when a
 * document with a `connectRef` is open on a connected gateway, and `connect.configLoad` loads it.
 *
 * ## Load (push) — `connect.configLoad`
 *
 * A projectless CONNECT (`GET /config/profiles` → `projectScoped: false`) cannot read the project
 * file, so the viewer reads it (`readDocument`, folder or HTTP backend) and pushes it with
 * `PUT /config` + `If-Match: <instance>:<revision>`. When the gateway already runs what the file
 * says, nothing is sent. When the gateway is empty, the file is loaded. Otherwise the call answers a
 * structured conflict (R2 #7) and only a second call with `action` + `confirm` (both revisions it
 * was shown) acts — the UI dialog's buttons dispatch exactly that call. A project-scoped gateway is
 * never pushed to (F9: it reads the file itself through `POST /project/active-document`).
 *
 * ## Write-back (§2.4 matrix)
 *
 * While a file is linked, every config write of `connect-store` passes the write hook installed here
 * (`connect-file-status`). It carries `If-Match` of the revision chain; the answer's
 * `X-Config-Revision` advances the chain (only ours — the gateway checked the precondition); then a
 * debounced, serial, coalescing job writes `fromLiveConfig(GET /config)` into the file:
 * inside a cross-tab lock (`navigator.locks`, R2 #3) it re-reads the gateway revision (≠ chain →
 * "Gateway was changed elsewhere", nothing written) and the file revision (≠ last → "The project file
 * was changed elsewhere"), then `writeDocument(expectedRevision)` (contract-documents-projects R6).
 * A load is not a write: it does not go through the hook, so a push never schedules a write-back;
 * and a write-back does not change the document's identity, so it never triggers a push.
 *
 * ## Lifecycle (R2 #6)
 *
 * Each link has an identity (backend, project, document, ref); a job captures it when it starts and
 * is dropped when it is no longer current. A document / project switch flushes the pending job
 * (≤ 3 s) before the next link; `pagehide` starts the job best effort; `beforeunload` warns while a
 * job is open. Every job runs with an `AbortSignal` handed to the backend's write.
 */

import {
  addInterface,
  removeInterface,
  fetchInterfaces,
  fetchProfiles,
  reloadConnectBridges,
} from './connect-config-ops';
import {
  getConnectSnapshot,
  getConnectWriteResyncTransport,
  connectWriteResyncResults,
  readConfigRevision,
  setConnectConfigWriteHook,
  subscribeConnectStore,
  connectAutoIntegrationSuppressed,
} from './connect-state';
import type { ConnectConfigRevision, ConnectInterface } from './connect-types';
import { getOpenDocumentBase } from '../editor/active-asset-store';
import type { CommandImpl } from './rv-command-registry';
import { setSignalRenameFileSettle } from '../engine/rv-signal-rename';
import { connectRestFetch, connectRestJson } from './connect-rest';
import {
  contentEquals,
  diffSummary,
  fromLiveConfig,
  liveIsEmpty,
  parseConnectFile,
  serializeConnectFile,
  toLiveConfig,
  type ConnectConfigFile,
  type LiveConnectConfig,
} from './connect-config-file';
import {
  CREDENTIALS_KEPT_NOTICE,
  FILE_CHANGED_ELSEWHERE,
  GATEWAY_CHANGED_ELSEWHERE,
  PROJECT_READ_ONLY,
  KEEP_OTHER_REFUSED,
  replacesOtherConfig,
  READ_ONLY_NOTICE,
} from './connect-file-texts';
import {
  classifyConfigWrite,
  ConnectConfigWriteRefusedError,
  getConnectFileStatus,
  isConnectProjectReadOnly,
  PUSH_MODE_PROFILE_HINT,
  resetConnectFileStatus,
  setConnectFileStatus,
  type ConnectConfigLoadConflict,
  type ConnectFileSettleResult,
} from './connect-file-status';
import { getProjectStore } from '../project/project-store';
import { readDocumentRef } from '../project/rv-project-refs';
import type { ProjectBackend } from '../project/backends/project-backend';
import { blockConnectDocumentValues, connectDocumentContext, connectMutationRefusal, getConnectLease,
  markConnectDocumentOwned, sameConnectDocument, setConnectBeforeLeaseRelease, setConnectWebDocument,
  transitionConnectDocument, usesDocumentLease } from './connect-document-lease';

const OLD_GATEWAY =
  'This CONNECT does not report configuration revisions — changes cannot be saved to the project file. Update CONNECT.';

/** How long a document switch waits for a pending write-back (§2.3). */
export const FLUSH_TIMEOUT_MS = 3000;
/** Debounce of the write-back (§2.4). */
export const WRITE_BACK_DEBOUNCE_MS = 300;

// ── Command contract (R2 #7) ─────────────────────────────────────────────

export interface ConnectConfigLoadArgs {
  /** Document id, path or name. */
  document?: string;
  action?: 'load' | 'keep';
  confirm?: { fileRevision?: string; gatewayRevision?: string };
  /** Flat aliases of `confirm` (MCP argument schema has no objects). */
  fileRevision?: string;
  gatewayRevision?: string;
}

export type ConnectConfigLoadResult =
  | {
    loaded: true;
    document: string;
    ref: string;
    /** `unchanged` = the gateway already ran the file; `load` = pushed; `keep` = gateway kept, written to the file. */
    outcome: 'unchanged' | 'load' | 'keep';
    readOnly: boolean;
    refused: Array<{ interfaceId: string; reason: string }>;
    credentialsNotice: string | null;
    saved?: ConnectFileSettleResult;
  }
  | ConnectConfigLoadConflict
  | { skipped: true; reason: string };

// ── Link state ───────────────────────────────────────────────────────────

interface LinkedFile {
  leaseId: string | null;
  id: number;
  backend: ProjectBackend;
  projectId: string | null;
  docId: string;
  ref: string;
  readOnly: boolean;
  serverUrl: string;
  fileRevision: string;
  prevFile: ConnectConfigFile;
  chain: ConnectConfigRevision;
  keepIds: Set<string>;
  writesBlocked: string | null;
}

let _linked: LinkedFile | null = null;
let _linkSeq = 0;
let _inflight = 0;
const _idleWaiters: Array<() => void> = [];
let _dirty = false;
let _timer: ReturnType<typeof setTimeout> | null = null;
let _running: Promise<ConnectFileSettleResult> | null = null;
let _abort: AbortController | null = null;
let _lastResult: ConnectFileSettleResult = { ok: true };
let _projectScoped: { serverUrl: string; value: boolean } | null = null;
/** The identity of the last automatic attempt that ended in a conflict / error (no re-prompt loop). */
let _lastAutoKey: string | null = null;

function _key(projectId: string | null, docId: string, ref: string): string {
  return `${projectId ?? ''}\u0000${docId}\u0000${ref}`;
}

function _ifMatch(rev: ConnectConfigRevision): string {
  return `${rev.instance}:${rev.revision}`;
}

/** Test seam / diagnostics: the current link. */
export function getLinkedConnectFile(): Readonly<Omit<LinkedFile, 'backend'>> | null {
  if (!_linked) return null;
  const { backend: _b, ...rest } = _linked;
  return rest;
}

// ── Document resolution ──────────────────────────────────────────────────

interface ResolvedDoc {
  path: string;
  backend: ProjectBackend;
  projectId: string | null;
  docId: string;
  docName: string;
  ref: string | null;
  readOnly: boolean;
}

function _resolveDocument(wanted: string | undefined): ResolvedDoc {
  const store = getProjectStore();
  const backend = store.getBackend();
  if (!backend) throw new Error('No project is open — open one with web_project_open.');
  const snap = store.getSnapshot();
  const w = (wanted ?? '').trim();
  if (!w) throw new Error('document is required (document id, path or name).');
  const doc = snap.documents.find(d => d.id === w)
    ?? snap.documents.find(d => d.path === w)
    ?? snap.documents.find(d => (d.name ?? '') === w);
  if (!doc || typeof doc.id !== 'string' || !doc.id) throw new Error(`No document "${w}" in this project.`);
  return {
    path: doc.path,
    backend,
    projectId: snap.project?.id ?? null,
    docId: doc.id,
    docName: doc.name ?? doc.id,
    ref: readDocumentRef(doc, 'connectRef'),
    readOnly: isConnectProjectReadOnly(backend, snap, doc),
  };
}

// ── Gateway I/O ──────────────────────────────────────────────────────────

function _serverUrl(): string {
  return getConnectSnapshot().serverUrl;
}

async function _getLive(signal?: AbortSignal): Promise<{ live: LiveConnectConfig; rev: ConnectConfigRevision | null }> {
  const identity = connectDocumentContext();
  const resp = await connectRestFetch(`${_serverUrl()}/config`, signal ? { signal } : undefined);
  if (!resp.ok) throw new Error(`CONNECT did not return its configuration (HTTP ${resp.status}).`);
  const live = await resp.json() as LiveConnectConfig;
  if (usesDocumentLease() && identity !== connectDocumentContext()) throw new Error('The open CONNECT document changed.');
  if (usesDocumentLease()) setConnectWebDocument((live.webDocument ?? null) as import('./connect-document-lease').ConnectDocumentKey | null);
  return { live, rev: readConfigRevision(resp) };
}

async function _isProjectScoped(): Promise<boolean> {
  const serverUrl = _serverUrl();
  if (_projectScoped && _projectScoped.serverUrl === serverUrl) return _projectScoped.value;
  const list = await fetchProfiles();
  _projectScoped = { serverUrl, value: list.projectScoped === true };
  return _projectScoped.value;
}

async function _readFile(backend: ProjectBackend, ref: string): Promise<{ file: ConnectConfigFile; revision: string; bytes: Uint8Array }> {
  const record = await backend.readDocument(ref);
  if (!record) throw new Error(`The configuration file "${ref}" was not found in the project.`);
  const parsed = parseConnectFile(record.bytes);
  if (!parsed.ok) throw new Error(`${ref}: ${parsed.reason}`);
  return { file: parsed.file, revision: String(record.revision), bytes: record.bytes };
}

// ── Load (connect.configLoad) ────────────────────────────────────────────

function _confirmOf(args: ConnectConfigLoadArgs): { fileRevision?: string; gatewayRevision?: string } {
  return {
    fileRevision: args.confirm?.fileRevision ?? args.fileRevision,
    gatewayRevision: args.confirm?.gatewayRevision ?? args.gatewayRevision,
  };
}

/** The availability rule of `connect.configLoad` (stated on the args, contract-commands-mcp R1). */
export function connectConfigLoadEnabled(args: ConnectConfigLoadArgs): true | { reason: string } {
  if (getConnectSnapshot().state !== 'connected') return { reason: 'CONNECT is not connected.' };
  if (!(args?.document ?? '').toString().trim()) return { reason: 'document is required (document id, path or name).' };
  if (args.action !== undefined && args.action !== 'load' && args.action !== 'keep') {
    return { reason: `Unknown action "${String(args.action)}" — use "load" or "keep".` };
  }
  if (args.action) {
    const c = _confirmOf(args);
    if (!c.fileRevision || !c.gatewayRevision) {
      return { reason: 'An action needs confirm: {fileRevision, gatewayRevision} from the conflict answer.' };
    }
  }
  return true;
}

/** The lazily loaded implementation of the `connect.configLoad` descriptor. */
export const connectConfigLoadImpl: CommandImpl<ConnectConfigLoadArgs, ConnectConfigLoadResult> = {
  enabled: (_ctx, args) => connectConfigLoadEnabled(args ?? {}),
  run: (_ctx, args) => runConnectConfigLoad(args ?? {}),
};

export interface ConnectInterfaceCreateArgs {
  document?: string;
  interface?: Omit<ConnectInterface, 'id' | 'signals'> & { id?: string };
  destination?: 'project' | 'gateway';
  replaceGatewayConfig?: boolean;
}
export type ConnectInterfaceCreateResult =
  | { decision: 'destination-required'; suggestedFile: string; readOnly: boolean; model: string; hostTakeover: boolean }
  | { decision: 'replace-required'; readOnly: boolean; otherDocument: { projectId: string | null; documentId: string; name?: string } }
  | { created: true; interface?: ConnectInterface; preparedContext: number };

export const connectInterfaceCreateImpl: CommandImpl<ConnectInterfaceCreateArgs, ConnectInterfaceCreateResult> = {
  enabled: (_ctx, args) => {
    if (args?.destination !== undefined && args.destination !== 'project' && args.destination !== 'gateway') {
      return { reason: 'destination must be project or gateway.' };
    }
    if (usesDocumentLease()) {
      const reason = connectMutationRefusal();
      if (reason) return { reason };
      // No project document open: nothing to save into; a host configuration is edited as before.
      if (_withoutProjectDocument(args)) return true;
      try {
        const doc = _resolveDocument(args?.document);
        if (args.destination === 'project' && doc.readOnly) return { reason: PROJECT_READ_ONLY };
      } catch (e) { return { reason: e instanceof Error ? e.message : String(e) }; }
    }
    return true;
  },
  run: (_ctx, args) => runConnectInterfaceCreate(args),
};

const _withoutProjectDocument = (args: ConnectInterfaceCreateArgs | undefined): boolean =>
  !args?.document?.trim() && !getConnectLease().document;

/** One preparation shared by UI and web_execute; a missing destination never writes. */
let _creatingInterface = 0;
export async function runConnectInterfaceCreate(args: ConnectInterfaceCreateArgs): Promise<ConnectInterfaceCreateResult> {
  const context = connectDocumentContext();
  _creatingInterface++;
  try { return await _createInterface(args); }
  finally {
    _creatingInterface--;
    if (!_creatingInterface && usesDocumentLease() && context !== connectDocumentContext()) void syncConnectFileToContext();
  }
}
async function _createInterface(args: ConnectInterfaceCreateArgs): Promise<ConnectInterfaceCreateResult> {
  const allowed = connectInterfaceCreateImpl.enabled(null as never, args);
  if (allowed !== true) throw new Error(allowed.reason);
  const context = connectDocumentContext();
  const finish = async (): Promise<ConnectInterfaceCreateResult> => ({ created: true,
    ...(args.interface ? { interface: await addInterface(args.interface, context) } : {}), preparedContext: context });
  if (!usesDocumentLease() || _withoutProjectDocument(args)) return finish();
  const doc = _resolveDocument(args.document);
  const store = getProjectStore();
  const key = { projectId: doc.projectId, documentId: doc.docId };
  const check = (): void => {
    if (store.getBackend() !== doc.backend || store.getSnapshot().project?.id !== doc.projectId
      || context !== connectDocumentContext() || !sameConnectDocument(getConnectLease().document, key)) {
      throw new Error('The open CONNECT document changed.');
    }
  };
  check();
  if (doc.ref) {
    if (!_linked || _linked.docId !== doc.docId || _linked.projectId !== doc.projectId || _linked.ref !== doc.ref) {
      const loaded = await runConnectConfigLoad({ document: doc.docId });
      check();
      if ('conflict' in loaded) throw new Error("Gateway configuration differs from the model's file");
    }
    return finish();
  }
  const stem = doc.path.replace(/\.glb$/i, '');
  const suggestedFile = `${stem}.connect.json`;
  const { live, rev } = await _getLive();
  check();
  const other = getConnectLease().webDocument;
  const foreign = !!other && !sameConnectDocument(other, key);
  const hostTakeover = !other && !liveIsEmpty(live);
  if (!args.destination) return { decision: 'destination-required', suggestedFile, readOnly: doc.readOnly,
    model: doc.docName, hostTakeover };
  const otherRow = other?.projectId === doc.projectId ? store.getSnapshot().documents.find(d => d.id === other.documentId) : undefined;
  if (foreign && !readDocumentRef(otherRow, 'connectRef') && !args.replaceGatewayConfig) {
    // Another model's only copy must survive until the caller explicitly confirms replacement.
    return { decision: 'replace-required', readOnly: doc.readOnly,
      otherDocument: { ...other!, ...(otherRow?.name ? { name: otherRow.name } : {}) } };
  }
  if (!rev) throw new Error(OLD_GATEWAY);
  let file: ConnectConfigFile | null = null;
  let ref: string | null = null;
  let fileRevision = '';
  if (args.destination === 'project') {
    if (doc.readOnly) throw new Error(PROJECT_READ_ONLY);
    file = fromLiveConfig(foreign ? {} : live, null, { name: doc.docName });
    for (let suffix = 1; ; suffix++) {
      check();
      ref = `${stem}${suffix === 1 ? '' : `-${suffix}`}.connect.json`;
      try {
        const written = await doc.backend.writeDocument(ref, serializeConnectFile(file), { expectedRevision: 'create' });
        fileRevision = String(written.revision);
        break;
      } catch (e) {
        if ((e as Error)?.name !== 'SceneRevisionConflictError') throw e;
      }
    }
    check();
    try {
      const manifest = await store.applyManifestDelta(current => {
        check();
        if (current.id !== doc.projectId) throw new Error('The open project changed.');
        const row = current.documents?.find(d => d.id === doc.docId);
        if (!row || readDocumentRef(row, 'connectRef')) throw new Error('The document is already linked or no longer exists.');
        return { ...current, documents: current.documents!.map(d => d.id === doc.docId ? { ...d, connectRef: ref! } : d) };
      });
      if (!manifest) throw new Error('The project manifest could not be written.');
    } catch {
      throw new Error(`Configuration file created, but it could not be linked to the model: ${ref}`);
    }
    check();
  }
  let chain = rev;
  if (!sameConnectDocument(other, key)) {
    const response = await connectRestFetch(`${_serverUrl()}/config`, { method: 'PUT',
      headers: { 'If-Match': _ifMatch(rev) }, body: JSON.stringify(foreign
        ? { interfaces: [], mirrors: [], mappings: [], webSocket: live.webSocket }
        : toLiveConfig(file ?? fromLiveConfig(live, null), live).body) });
    check();
    if (!response.ok) throw new Error(`CONNECT refused the configuration (HTTP ${response.status}).`);
    chain = readConfigRevision(response) ?? rev;
    markConnectDocumentOwned();
    await fetchInterfaces();
    void reloadConnectBridges();
  }
  if (file && ref) {
    _linkAndReport({ ...doc, ref }, ref, file, fileRevision, chain, 'unchanged', toLiveConfig(file, foreign ? {} : live));
  }
  check();
  const result = await finish();
  check();
  markConnectDocumentOwned();
  return result;
}

/**
 * `connect.configLoad` — load the document's linked CONNECT file into a projectless gateway.
 * Never a history step (project lifecycle, contract-commands-mcp R3).
 */
export async function runConnectConfigLoad(args: ConnectConfigLoadArgs, opts: { retry?: boolean } = {}): Promise<ConnectConfigLoadResult> {
  const en = connectConfigLoadEnabled(args);
  if (en !== true) throw new Error(en.reason);
  const doc = _resolveDocument(args.document);
  if (!doc.ref) {
    throw new Error(`"${doc.docName}" has no CONNECT configuration bound — bind one with document.bind (field connectRef).`);
  }
  const ref = doc.ref;
  if (await _isProjectScoped()) {
    return { skipped: true, reason: 'This CONNECT serves a project folder and reads the configuration itself.' };
  }
  if (usesDocumentLease()) {
    _wire();
    await transitionConnectDocument({ projectId: doc.projectId, documentId: doc.docId });
    const reason = connectMutationRefusal();
    if (reason) throw new Error(reason);
  }
  const identity = connectDocumentContext();
  const check = (): void => {
    if (getProjectStore().getBackend() !== doc.backend || (usesDocumentLease() && identity !== connectDocumentContext())) {
      throw new Error('The open CONNECT document changed.');
    }
  };
  // A pending write-back of the previous link goes first (§2.3).
  if (_linked && _key(_linked.projectId, _linked.docId, _linked.ref) !== _key(doc.projectId, doc.docId, ref)) {
    await flushConnectFile(FLUSH_TIMEOUT_MS);
    _unlink();
  }

  setConnectFileStatus({ loading: true });
  try {
    const { file, revision: fileRevision } = await _readFile(doc.backend, ref);
    const { live, rev } = await _getLive();
    check();
    if (!rev) throw new Error(OLD_GATEWAY);
    const gatewayRevision = _ifMatch(rev);
    // Whose configuration does the gateway hold? A configuration of ANOTHER model (plan-2284
    // Phase 5 lease) is never a "differs from this file" decision (nighttest 2026-11-08): with its
    // own project file it is safe on disk and this model's file simply loads; stored only on CONNECT,
    // loading replaces that model's only copy — said so, and "keep" is never offered, because it
    // would copy that model's interfaces into this model's file.
    const key = { projectId: doc.projectId, documentId: doc.docId };
    const owner = usesDocumentLease() ? ((live.webDocument ?? null) as { projectId: string | null; documentId: string } | null) : null;
    const foreign = !!owner && !sameConnectDocument(owner, key);
    const ownerRow = foreign && owner!.projectId === doc.projectId
      ? getProjectStore().getSnapshot().documents.find(d => d.id === owner!.documentId) : undefined;
    const foreignFileBacked = foreign && !!readDocumentRef(ownerRow, 'connectRef');
    const otherDocument = foreign && !foreignFileBacked
      ? { ...owner!, ...(ownerRow?.name ? { name: ownerRow.name } : {}) } : undefined;
    const conflict = (): ConnectConfigLoadConflict => {
      const c: ConnectConfigLoadConflict = otherDocument ? {
        conflict: true,
        document: doc.docId,
        ref,
        fileRevision,
        gatewayRevision,
        diffSummary: replacesOtherConfig(otherDocument.name ?? otherDocument.documentId),
        actions: ['load'],
        keepDisabledReason: KEEP_OTHER_REFUSED,
        otherDocument,
      } : {
        conflict: true,
        document: doc.docId,
        ref,
        fileRevision,
        gatewayRevision,
        diffSummary: diffSummary(file, live),
        actions: doc.readOnly ? ['load'] : ['load', 'keep'],
        ...(doc.readOnly ? { keepDisabledReason: PROJECT_READ_ONLY } : {}),
      };
      setConnectFileStatus({ conflict: c, path: ref, documentId: doc.docId, readOnly: doc.readOnly });
      return c;
    };

    if (!args.action) {
      if (contentEquals(file, live)) {
        if (usesDocumentLease() && !sameConnectDocument(getConnectLease().webDocument,
          { projectId: doc.projectId, documentId: doc.docId })) {
          return await _push(doc, ref, file, fileRevision, live, rev, opts, args);
        }
        return _linkAndReport(doc, ref, file, fileRevision, rev, 'unchanged', toLiveConfig(file, live));
      }
      if (foreignFileBacked) return await _push(doc, ref, file, fileRevision, live, rev, opts, args);
      if (!liveIsEmpty(live)) return conflict();
      return await _push(doc, ref, file, fileRevision, live, rev, opts, args);
    }

    // An action is bound to exactly the state that was shown (F2).
    const c = _confirmOf(args);
    if (c.fileRevision !== fileRevision || c.gatewayRevision !== gatewayRevision) return conflict();
    if (args.action === 'keep') {
      if (doc.readOnly) throw new Error(PROJECT_READ_ONLY);
      if (foreign) throw new Error(KEEP_OTHER_REFUSED);
      const result = _linkAndReport(doc, ref, file, fileRevision, rev, 'keep', toLiveConfig(file, live));
      // "Keep gateway and save to file": the gateway state becomes the file — now, not on the next edit.
      _markDirty();
      const saved = await flushConnectFile(FLUSH_TIMEOUT_MS);
      return { ...result, ...(saved ? { saved } : {}) };
    }
    return await _push(doc, ref, file, fileRevision, live, rev, opts, args);
  } finally {
    setConnectFileStatus({ loading: false });
  }
}

async function _push(
  doc: ResolvedDoc, ref: string, file: ConnectConfigFile, fileRevision: string,
  live: LiveConnectConfig, rev: ConnectConfigRevision, opts: { retry?: boolean }, args: ConnectConfigLoadArgs,
): Promise<ConnectConfigLoadResult> {
  const context = connectDocumentContext();
  const push = toLiveConfig(file, live);
  const resp = await connectRestFetch(`${_serverUrl()}/config`, {
    method: 'PUT',
    headers: { 'If-Match': _ifMatch(rev) },
    body: JSON.stringify(push.body),
  });
  if (resp.status === 409) {
    // The gateway moved between the check and the load: ask again on the state it has now (F2).
    if (opts.retry) throw new Error(GATEWAY_CHANGED_ELSEWHERE);
    const again = await runConnectConfigLoad({ document: args.document }, { retry: true });
    return again;
  }
  if (!resp.ok) {
    let message = `HTTP ${resp.status}`;
    try {
      const body = await resp.json() as { error?: string; message?: string; details?: string[] };
      message = [body.error ?? body.message ?? message, ...(body.details ?? [])].join(': ');
    } catch { /* keep the status */ }
    throw new Error(`CONNECT refused the configuration: ${message}`);
  }
  const next = readConfigRevision(resp);
  if (getProjectStore().getBackend() !== doc.backend || (usesDocumentLease()
    && (context !== connectDocumentContext() || !sameConnectDocument(getConnectLease().document, { projectId: doc.projectId, documentId: doc.docId })))) {
    throw new Error('The open CONNECT document changed.');
  }
  if (usesDocumentLease()) markConnectDocumentOwned();
  const result = _linkAndReport(doc, ref, file, fileRevision, next ?? rev, 'load', push);
  if (!next || next.instance !== rev.instance) _blockWrites(OLD_GATEWAY);
  // Show what the gateway runs now.
  await fetchInterfaces();
  void reloadConnectBridges();
  return result;
}

function _linkAndReport(
  doc: ResolvedDoc, ref: string, file: ConnectConfigFile, fileRevision: string, chain: ConnectConfigRevision,
  outcome: 'unchanged' | 'load' | 'keep', push: ReturnType<typeof toLiveConfig>,
): ConnectConfigLoadResult {
  _linked = {
    leaseId: getConnectLease().leaseId,
    id: ++_linkSeq,
    backend: doc.backend,
    projectId: doc.projectId,
    docId: doc.docId,
    ref,
    readOnly: doc.readOnly,
    serverUrl: _serverUrl(),
    fileRevision,
    prevFile: file,
    chain: { ...chain },
    keepIds: new Set(push.refused.map(r => r.interfaceId)),
    writesBlocked: null,
  };
  _lastAutoKey = null;
  _dirty = false;
  _lastResult = { ok: true };
  _installHooks();
  setConnectFileStatus({
    pushMode: true,
    path: ref,
    documentId: doc.docId,
    readOnly: doc.readOnly,
    state: doc.readOnly ? 'idle' : 'saved',
    reason: null,
    refused: push.refused,
    ignoredLogins: push.ignoredLogins.length > 0,
    writesBlocked: null,
    conflict: null,
  });
  return {
    loaded: true,
    document: doc.docId,
    ref,
    outcome,
    readOnly: doc.readOnly,
    refused: push.refused,
    credentialsNotice: push.ignoredLogins.length > 0 ? CREDENTIALS_KEPT_NOTICE : null,
  };
}

function _blockWrites(reason: string): void {
  if (!_linked) return;
  _linked.writesBlocked = reason;
  setConnectFileStatus({ writesBlocked: reason, state: 'not-saved', reason });
}

function _unlink(): void {
  if (_timer) { clearTimeout(_timer); _timer = null; }
  _abort?.abort();
  _abort = null;
  _dirty = false;
  _linked = null;
  setConnectConfigWriteHook(null);
  setSignalRenameFileSettle(null);
}

/** Forget the link (disconnect, server change, the open document lost its `connectRef`). */
export function unlinkConnectFile(opts: { keepStatus?: boolean } = {}): void {
  _unlink();
  _projectScoped = null;
  _lastAutoKey = null;
  if (!opts.keepStatus) resetConnectFileStatus();
}

// ── Write hook (§2.4) ────────────────────────────────────────────────────

interface HookToken { linkId: number; path: string }

/**
 * The config-write wrapper connect-store calls while push mode is on: classify; refuse visibly
 * (profiles, broken chain); else `If-Match` of the chain, then {@link _afterWrite}.
 */
async function _guardedWrite(url: string, init: RequestInit | undefined, path: string): Promise<Response> {
  const link = _linked;
  const kind = classifyConfigWrite(path, init?.method ?? 'GET', init?.body);
  if (!link || !kind) return connectRestFetch(url, init);
  if (kind === 'profile') {
    throw new ConnectConfigWriteRefusedError(`${PUSH_MODE_PROFILE_HINT} — profiles are not used while it is linked.`);
  }
  if (link.writesBlocked) throw new ConnectConfigWriteRefusedError(link.writesBlocked);
  _inflight++;
  const token: HookToken = { linkId: link.id, path };
  const headers = new Headers(init?.headers);
  headers.set('If-Match', _ifMatch(link.chain));
  let resp: Response;
  try {
    resp = await connectRestFetch(url, { ...init, headers });
  } catch (e) {
    _afterWrite(token, null);
    throw e;
  }
  _afterWrite(token, resp);
  return resp;
}

function _installHooks(): void {
  setSignalRenameFileSettle(() => (_linked ? flushConnectFile(FLUSH_TIMEOUT_MS * 3) : Promise.resolve(null)));
  setConnectConfigWriteHook(_guardedWrite);
}

function _afterWrite(t: HookToken, resp: Response | null): void {
  _inflight = Math.max(0, _inflight - 1);
  if (_inflight === 0) for (const w of _idleWaiters.splice(0)) w();
  const link = _linked;
  if (!link || link.id !== t.linkId) return;
  if (!resp) {
    // The answer broke off: whether the gateway took the write is unknown — the chain is too.
    _blockWrites('The answer from CONNECT broke off — load the configuration again before editing.');
    return;
  }
  if (resp.status === 409) {
    void _onPossibleMismatch(link, resp);
    return;
  }
  if (!resp.ok) return; // refused: nothing changed
  const rev = readConfigRevision(resp);
  if (!rev || rev.instance !== link.chain.instance) {
    _blockWrites(`${OLD_GATEWAY} (${t.path})`);
    return;
  }
  if (rev.revision > link.chain.revision) link.chain = rev;
  _markDirty();
}

async function _onPossibleMismatch(link: LinkedFile, resp: Response): Promise<void> {
  let body: { code?: unknown; scope?: unknown } = {};
  try { body = await resp.clone().json() as typeof body; } catch { return; }
  if (body.code !== 'revision-mismatch' || body.scope !== 'store') return;
  if (_linked !== link) return;
  _blockWrites(`${GATEWAY_CHANGED_ELSEWHERE} — load the configuration again or keep the gateway.`);
  // Offer the decision again (the dialog is the recovery path).
  _lastAutoKey = null;
  try {
    await runConnectConfigLoad({ document: link.docId });
  } catch { /* the status already says why */ }
}

function _markDirty(): void {
  const link = _linked;
  if (!link || link.readOnly) return;
  _dirty = true;
  setConnectFileStatus({ state: 'saving', reason: null });
  if (_timer) clearTimeout(_timer);
  _timer = setTimeout(() => { _timer = null; void _drain(); }, WRITE_BACK_DEBOUNCE_MS);
}

function _waitIdle(maxMs: number): Promise<void> {
  if (_inflight === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, maxMs);
    _idleWaiters.push(() => { clearTimeout(t); resolve(); });
  });
}

/** Run every pending write-back now, serially. */
async function _drain(): Promise<ConnectFileSettleResult> {
  if (_timer) { clearTimeout(_timer); _timer = null; }
  for (;;) {
    if (_running) { await _running; continue; }
    if (!_dirty || !_linked) return _lastResult;
    _dirty = false;
    const link = _linked;
    _running = _writeBackOnce(link).finally(() => { _running = null; });
    _lastResult = await _running;
  }
}

/**
 * Wait for the pending write-back (at most `timeoutMs`) and say whether the file holds the gateway
 * state. `null`: no file linked. A job still running after the timeout is aborted (R2 #6).
 */
export async function flushConnectFile(timeoutMs = FLUSH_TIMEOUT_MS): Promise<ConnectFileSettleResult | null> {
  if (!_linked) return null;
  if (_linked.readOnly) return { ok: false, reason: READ_ONLY_NOTICE };
  if (!_dirty && !_running && !_timer) {
    if (_inflight > 0) await _waitIdle(timeoutMs);
    if (!_dirty) return _lastResult;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<ConnectFileSettleResult>((resolve) => {
    timer = setTimeout(() => {
      _abort?.abort();
      resolve({ ok: false, reason: 'Saving took too long and was stopped.' });
    }, timeoutMs);
  });
  try {
    await Promise.race([_waitIdle(timeoutMs), timeout]);
    return await Promise.race([_drain(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Is a write-back open (dirty, scheduled, running or a write in flight)? */
export function hasPendingConnectFileWrite(): boolean {
  return !!_linked && !_linked.readOnly && (_dirty || !!_running || !!_timer || _inflight > 0);
}

/** A cross-tab exclusive lock on the file (R2 #3); without Web Locks the job runs unlocked. */
async function _withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const locks = (typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined);
  if (!locks || typeof locks.request !== 'function') return fn();
  return locks.request(key, { mode: 'exclusive' }, fn) as Promise<T>;
}

function _notSaved(reason: string): ConnectFileSettleResult {
  if (usesDocumentLease() && _linked) _blockWrites(reason);
  setConnectFileStatus({ state: 'not-saved', reason });
  return { ok: false, reason };
}

async function _writeBackOnce(link: LinkedFile): Promise<ConnectFileSettleResult> {
  const abort = new AbortController();
  _abort = abort;
  const current = (): boolean => _linked === link && !abort.signal.aborted;
  setConnectFileStatus({ state: 'saving', reason: null });
  try {
    // Writes still on the wire land first; their answers advance the chain.
    await _waitIdle(FLUSH_TIMEOUT_MS);
    return await _withFileLock(`rv-connect-file:${link.projectId ?? ''}:${link.ref}`, async () => {
      if (!current()) return { ok: false, reason: 'The document changed before the configuration was saved.' };
      // The same backend object as at link time — a project switch never writes into the next project.
      if (getProjectStore().getBackend() !== link.backend) {
        return { ok: false, reason: 'The project changed before the configuration was saved.' };
      }
      const { live, rev } = await _getLive(abort.signal);
      if (!current()) return { ok: false, reason: 'The document changed before the configuration was saved.' };
      if (!rev || rev.instance !== link.chain.instance || rev.revision !== link.chain.revision) {
        if (_inflight > 0) { _dirty = true; return { ok: false, reason: 'A change is still being sent.' }; }
        _blockWrites(`${GATEWAY_CHANGED_ELSEWHERE} — load the configuration again or keep the gateway.`);
        return _notSaved(GATEWAY_CHANGED_ELSEWHERE);
      }
      // The file revision is re-checked INSIDE the lock (R2 #3): another tab may have just written it.
      const record = await link.backend.readDocument(link.ref);
      if (!current()) return { ok: false, reason: 'The document changed before the configuration was saved.' };
      if (!record) return _notSaved(`The configuration file "${link.ref}" no longer exists.`);
      if (String(record.revision) !== link.fileRevision) return _notSaved(FILE_CHANGED_ELSEWHERE);
      const next = fromLiveConfig(live, link.prevFile, { keepInterfaceIds: link.keepIds });
      const bytes = serializeConnectFile(next);
      if (_sameBytes(bytes, record.bytes)) {
        link.prevFile = next;
        setConnectFileStatus({ state: 'saved', reason: null });
        return { ok: true };
      }
      const written = await link.backend.writeDocument(link.ref, bytes, {
        expectedRevision: link.fileRevision,
        signal: abort.signal,
      });
      // Committed: the identity may have moved on meanwhile, but the file IS written.
      link.fileRevision = String(written.revision);
      link.prevFile = next;
      if (_linked === link) setConnectFileStatus({ state: 'saved', reason: null });
      return { ok: true };
    });
  } catch (e) {
    const err = e as { name?: string; message?: string };
    if (_linked !== link) return { ok: false, reason: err?.message ?? String(e) };
    if (err?.name === 'AbortError') return _linked === link ? _notSaved('Saving was interrupted.') : { ok: false, reason: 'Saving was interrupted.' };
    if (err?.name === 'SceneRevisionConflictError') return _notSaved(FILE_CHANGED_ELSEWHERE);
    return _notSaved(err?.message ?? String(e));
  } finally {
    if (_abort === abort) _abort = null;
  }
}

function _sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ── Context changes (open document, connection) ──────────────────────────

let _syncing: Promise<void> | null = null;
let _syncAgain = false;

/** The open document's identity, read from the same seams the hero card reads. */
export type OpenDocumentIdentity = { projectId: string | null; docId: string | null; ref: string | null };

/**
 * Bring the link in line with what is open (called by connect-store on document / project /
 * connection changes). Never throws; failures land in the status.
 */
export function syncConnectFileToContext(identity: OpenDocumentIdentity = currentDocumentIdentity()): Promise<void> {
  _wire();
  // The socket owns a CONNECT-folder lease independently of automatic file sync.
  if (usesDocumentLease() && connectAutoIntegrationSuppressed()) return Promise.resolve();
  if (usesDocumentLease() && !sameConnectDocument(getConnectLease().document,
    identity.docId ? { projectId: identity.projectId, documentId: identity.docId } : null)) blockConnectDocumentValues();
  if (_syncing) { _syncAgain = true; return _syncing; }
  _syncing = (async () => {
    try {
      let id: OpenDocumentIdentity | null = identity;
      while (id) {
        _syncAgain = false;
        await _syncOnce(id);
        id = _syncAgain ? currentDocumentIdentity() : null;
      }
    } finally {
      _syncing = null;
    }
  })();
  return _syncing;
}


/** The open document and its bound CONNECT file (the seams the hero card reads). */
export function currentDocumentIdentity(): OpenDocumentIdentity {
  const snap = getProjectStore().getSnapshot();
  const projectId = snap.project?.id ?? null;
  const base = getOpenDocumentBase();
  if (!base || base.kind !== 'document') return { projectId, docId: null, ref: null };
  const doc = snap.documents.find(d => d.id === base.documentId)
    ?? (base.path ? snap.documents.find(d => d.path === base.path) : undefined);
  return { projectId, docId: doc?.id ?? null, ref: doc ? readDocumentRef(doc, 'connectRef') : null };
}

let _wired = false;
/** Once loaded: page-lifecycle listeners, and a gateway switch drops the link. */
function _wire(): void {
  if (_wired) return;
  _wired = true;
  setConnectBeforeLeaseRelease(_flushAndUnlink);
  installConnectFileLifecycle();
  let url = getConnectSnapshot().serverUrl;
  subscribeConnectStore(() => {
    const now = getConnectSnapshot().serverUrl;
    if (now !== url) { url = now; unlinkConnectFile(); }
  });
}

async function _syncOnce(id: OpenDocumentIdentity): Promise<void> {
  if (_creatingInterface) return;
  // Check again for a queued re-sync after a source switch (E13).
  if (connectAutoIntegrationSuppressed()) {
    if (usesDocumentLease()) return;
    id = { ...id, docId: null, ref: null };
  }
  // plan-2394 M8: the project this sync is FOR. A switch during an await below (a CONNECT folder
  // with the same ids opening, say) must not let this sync resolve or push in the new project.
  const backendAtStart = getProjectStore().getBackend();
  const stillSameSource = (): boolean =>
    getProjectStore().getBackend() === backendAtStart && !connectAutoIntegrationSuppressed();
  if (getConnectSnapshot().state !== 'connected') return;
  if (usesDocumentLease()) {
    await transitionConnectDocument(id.docId ? { projectId: id.projectId, documentId: id.docId } : null);
    if (connectMutationRefusal()) return;
    if (id.docId && !sameConnectDocument(getConnectLease().document, { projectId: id.projectId, documentId: id.docId })) return;
  }
  if (!id.docId || !id.ref) {
    if (_linked) {
      const left = _linked.ref;
      const saved = await flushConnectFile(FLUSH_TIMEOUT_MS);
      _unlink();
      if (saved && !saved.ok) {
        setConnectFileStatus({ pushMode: true, path: left, state: 'not-saved', reason: saved.reason, conflict: null });
      } else {
        resetConnectFileStatus();
      }
    }
    return;
  }
  const key = _key(id.projectId, id.docId, id.ref);
  // Already linked to exactly this — e.g. our own write-back just touched the file: no push (§2.3).
  if (_linked && _key(_linked.projectId, _linked.docId, _linked.ref) === key && _linked.serverUrl === _serverUrl()
    && (!usesDocumentLease() || _linked.leaseId === getConnectLease().leaseId)) return;
  if (_lastAutoKey === key) return;
  if (!stillSameSource()) return;
  _lastAutoKey = key;
  try {
    const result = await runConnectConfigLoad({ document: id.docId });
    if ('skipped' in result) resetConnectFileStatus();
  } catch (e) {
    setConnectFileStatus({
      pushMode: true, path: id.ref, documentId: id.docId,
      state: 'not-saved', reason: e instanceof Error ? e.message : String(e),
    });
  }
}

async function _flushAndUnlink(): Promise<void> {
  const left = _linked;
  const saved = await flushConnectFile(FLUSH_TIMEOUT_MS);
  _unlink();
  _lastAutoKey = null;
  if (saved && !saved.ok) {
    setConnectFileStatus({ pushMode: true, path: left?.ref ?? null, documentId: left?.docId ?? null,
      state: 'not-saved', reason: saved.reason, conflict: null,
      previousSaveError: `Configuration: ${left?.ref ?? ''} · Not saved: ${saved.reason}` });
  } else resetConnectFileStatus();
}

/** Model/project teardown keeps the owning socket alive until CONNECT confirms its stop. */
export async function leaveConnectDocument(): Promise<void> {
  _wire();
  blockConnectDocumentValues();
  if (usesDocumentLease()) await transitionConnectDocument(null);
  else await _flushAndUnlink();
}

// ── Page lifecycle (R2 #6) ───────────────────────────────────────────────

const _onPageHide = (): void => {
  // Best effort: start the job now — the page may still get the time to finish it.
  if (hasPendingConnectFileWrite()) void _drain();
};

const _onBeforeUnload = (e: BeforeUnloadEvent): void => {
  if (!hasPendingConnectFileWrite()) return;
  e.preventDefault();
  // Legacy browsers need a returnValue to show the prompt.
  e.returnValue = '';
};

let _lifecycleInstalled = false;

/** Install the page-lifecycle listeners (idempotent). */
export function installConnectFileLifecycle(): () => void {
  if (!_lifecycleInstalled && typeof window !== 'undefined') {
    window.addEventListener('pagehide', _onPageHide);
    window.addEventListener('beforeunload', _onBeforeUnload);
    _lifecycleInstalled = true;
  }
  return () => {
    if (!_lifecycleInstalled || typeof window === 'undefined') return;
    window.removeEventListener('pagehide', _onPageHide);
    window.removeEventListener('beforeunload', _onBeforeUnload);
    _lifecycleInstalled = false;
  };
}

/** @internal Reset everything (tests). */
export function _resetConnectFileSync(): void {
  _unlink();
  _inflight = 0;
  _idleWaiters.splice(0);
  _running = null;
  _lastResult = { ok: true };
  _projectScoped = null;
  _lastAutoKey = null;
  _syncing = null;
  _syncAgain = false;
  resetConnectFileStatus();
}

/** @internal Current status (re-exported for tests). */
export { getConnectFileStatus };

export interface ConnectInterfaceRemoveArgs { document?: string; interfaceId?: string }
export type ConnectInterfaceRemoveResult = { removed: true } | { partial: 'gateway-removed, file-not-saved'; reason: string };

/** A gateway edited without a project document (host configuration, no lease): no file to keep in step. */
const _withoutRemoveDocument = (args: ConnectInterfaceRemoveArgs | undefined): boolean =>
  !usesDocumentLease() || (args?.document === undefined && getOpenDocumentBase()?.kind !== 'document');

export const connectInterfaceRemoveImpl: CommandImpl<ConnectInterfaceRemoveArgs, ConnectInterfaceRemoveResult> = {
  enabled: (_ctx, args) => {
    try {
      if (!getConnectSnapshot().interfaces.some(i => i.id === args?.interfaceId)) return { reason: 'Unknown interface.' };
      if (args?.document !== undefined) {
        const doc = _resolveDocument(args.document);
        const base = getOpenDocumentBase();
        if (!base || base.kind !== 'document' || base.documentId !== doc.docId) return { reason: 'document must be the open document.' };
      }
      return true;
    } catch (e) { return { reason: e instanceof Error ? e.message : String(e) }; }
  },
  run: async (ctx, args) => {
    const allowed = connectInterfaceRemoveImpl.enabled(ctx, args);
    if (allowed !== true) throw new Error(allowed.reason);
    const id = currentDocumentIdentity();
    const link = !_withoutRemoveDocument(args) && _linked && _linked.docId === id.docId
      && _linked.projectId === id.projectId && _linked.ref === id.ref
      && _linked.backend === getProjectStore().getBackend() && _linked.serverUrl === _serverUrl() ? _linked : null;
    const context = connectDocumentContext();
    // Deletion is always decided by CONNECT; file guards only govern the subsequent save.
    const response = await removeInterface(args.interfaceId!);
    if (!link) return { removed: true };
    try {
      if (_linked !== link || context !== connectDocumentContext()) throw new Error('The open CONNECT document changed.');
      const store = getProjectStore();
      const snapshot = store.getSnapshot();
      if (isConnectProjectReadOnly(store.getBackend(), snapshot, snapshot.documents.find(d => d.id === link.docId))) throw new Error(PROJECT_READ_ONLY);
      if (link.readOnly) throw new Error(READ_ONLY_NOTICE);
      if (link.writesBlocked) throw new Error(link.writesBlocked);
      const rev = readConfigRevision(response);
      if (!rev) throw new Error(OLD_GATEWAY);
      if (rev.instance !== link.chain.instance || rev.revision !== link.chain.revision + 1) throw new Error(GATEWAY_CHANGED_ELSEWHERE);
      link.chain = rev;
      _markDirty();
      const saved = await flushConnectFile();
      if (_linked !== link || context !== connectDocumentContext() || getOpenDocumentBase()?.kind !== 'document'
        || (getOpenDocumentBase() as { documentId?: string } | null)?.documentId !== link.docId) throw new Error('The open CONNECT document changed.');
      if (link.writesBlocked) throw new Error(link.writesBlocked);
      if (!saved || !saved.ok) throw new Error(saved && !saved.ok ? saved.reason : 'The CONNECT file was not saved.');
      return { removed: true };
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      if (_linked === link) _blockWrites(reason);
      // The whole sentence is built here, in the lazy chunk: the panel only shows it (eager budget).
      return { partial: 'gateway-removed, file-not-saved', reason: `Interface deleted on CONNECT. The project file was not updated: ${reason}` };
    }
  },
};

/** Resend model inputs on the live stream; runtime operation, no file sync or revision change. */
export const connectInterfaceResyncWritesImpl: CommandImpl<{ interfaceId?: string }, unknown> = {
  enabled: (ctx, args) => {
    const socket = getConnectWriteResyncTransport(ctx.viewer);
    if (!socket?.writeResyncAvailable) return { reason: 'CONNECT write reconciliation is unavailable.' };
    if (args?.interfaceId !== undefined) {
      if (typeof args.interfaceId !== 'string' || !args.interfaceId.trim()) return { reason: 'No interface selected.' };
      const snapshot = getConnectSnapshot();
      if (!snapshot.interfaces.some(i => i.id === args.interfaceId)) return { reason: 'The selected CONNECT interface no longer exists.' };
      if (['Stopped', 'Disabled'].includes(snapshot.interfaceStatus[args.interfaceId]?.status ?? '')) return { reason: 'The selected CONNECT interface is not running.' };
    }
    return true;
  },
  run: async (ctx, args) => {
    const enabled = connectInterfaceResyncWritesImpl.enabled(ctx, args);
    if (enabled !== true) throw new Error(enabled.reason);
    const key = args?.interfaceId ?? '*';
    try {
      // ready validates the target before any value is sent. A later target
      // failure can still leave accepted values in CONNECT's store (no rollback).
      const result = await getConnectWriteResyncTransport(ctx.viewer)!.requestWriteResync(args?.interfaceId);
      const message = result.message ?? (result.interfaces.length > 0
        ? `Input write resynchronization triggered for: ${result.interfaces.join(', ')}.`
        : 'No input write resynchronization was triggered.');
      connectWriteResyncResults.set(previous => ({ ...previous, [key]: message }));
      return { interfaces: result.interfaces, message };
    } catch (error) {
      connectWriteResyncResults.set(previous => ({ ...previous, [key]: error instanceof Error ? error.message : String(error) }));
      throw error;
    }
  },
};

export const connectInterfaceReconnectImpl: CommandImpl<{ interfaceId?: string }, unknown> = {
  enabled: (_ctx, args) => (typeof args?.interfaceId === 'string' && args.interfaceId.trim() ? true : { reason: 'No interface selected.' }),
  run: async (_ctx, args) => {
    const status = await connectRestJson<unknown>(`${getConnectSnapshot().serverUrl}/config/interfaces/${encodeURIComponent(args.interfaceId!.trim())}/restart`, { method: 'POST' });
    return { message: 'Restart triggered', status };
  },
};
