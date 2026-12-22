// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * A small in-memory CONNECT for the plan-2025 P7 client tests: `GET /config*` with the store
 * revision headers, `POST /config/ops` with the patch semantics of `Core/ConfigOps.cs` (the subset
 * the browser sends), optimistic concurrency (`409 revision-conflict`), and the rename route with
 * `storeRevision` (an apply checks its `renameRevision`; a repeated apply with the same operation id
 * returns the remembered first outcome, like `SignalRenameOperations`). `ops: false` turns it into an
 * older CONNECT (404 on `/config/ops`). `breakOpsBody` commits the next batch and then breaks the
 * answer's body (the connection drops after the status line).
 *
 * plan-2284: `GET`/`PUT /config` (full replace, login fields `null` = keep), `/config/profiles`
 * (`projectScoped`), `/health`, and the phase-1 revision contract on every config write:
 * `If-Match: <instance>:<revision>` → `409 {code:'revision-mismatch', scope:'store'}` on mismatch,
 * `X-Config-Revision`/`X-Config-Instance` on every write answer. `ifMatch: false` = a CONNECT before
 * phase 1 (ignores the header, no revision headers on writes).
 *
 * Not a test file (no `.test.` in the name): imported by the tests that need it.
 */

import { vi } from 'vitest';
import type { ConnectDocumentKey, LeaseTransport } from '../src/core/hmi/connect-document-lease';
import type {
  ConnectConfigOp,
  ConnectInterface,
  ConnectInterfaceSignal,
  ConnectMirrorRule,
  ConnectSignalMapping,
} from '../src/core/hmi/connect-store';

export interface FakeGatewayCall { method: string; path: string; body: unknown; ifMatch?: string | null; leaseId?: string | null }

export interface FakeGateway {
  documentLease: boolean;
  webDocument: ConnectDocumentKey | null;
  leaseId: string | null;
  leaseDocument: ConnectDocumentKey | null;
  heldByOther: boolean;
  teardownFailed: boolean;
  releaseDelayMs: number;
  leaseEvents: string[];
  leaseRequest: LeaseTransport;
  interfaces: ConnectInterface[];
  mirrors: ConnectMirrorRule[];
  mappings: ConnectSignalMapping[];
  revision: number;
  instance: string;
  /** false = an older CONNECT without the write core. */
  ops: boolean;
  /** false = an older CONNECT without the rename route. */
  rename: boolean;
  calls: FakeGatewayCall[];
  /** Answer the next n `/config/ops` with this status/body instead of applying them. */
  failOps: Array<{ status: number; body: unknown }>;
  /** Drop the answer of the next rename APPLY (network error after the commit). */
  loseRenameAnswer: boolean;
  renameStatus: Map<string, string>;
  /** Remembered rename apply outcomes by operation id (status + body). */
  renameResults: Map<string, { status: number; body: unknown }>;
  /** Forget every remembered rename outcome (CONNECT restarted / the id was evicted). */
  forgetRenames(): void;
  /** Commit the next n `/config/ops` batches, then break the answer body after the status line. */
  breakOpsBody: number;
  /** Called right after a rename apply committed (before the answer leaves) — e.g. a concurrent write. */
  afterRenameCommit: (() => void) | null;
  /** Simulate a write by another client: bump the revision. */
  bump(): void;
  /** plan-2284: the gateway serves a project folder (`GET /config/profiles` → projectScoped). */
  projectScoped: boolean;
  /** plan-2284: phase-1 revision contract (If-Match + revision headers on writes). */
  ifMatch: boolean;
  /** Gateway-level settings `PUT /config` must carry through. */
  webSocket: Record<string, unknown>;
  /** Stored login values by interface id (the read view returns `password: null`). */
  passwords: Map<string, string>;
  /** Delay (ms) of the next `PUT /config` answer. */
  putConfigDelayMs: number;
  /** Every `PUT /config` body. */
  configPuts(): unknown[];
  opsCalls(): Array<{ expectedRevision?: number; expectedInstance?: string; ops: ConnectConfigOp[] }>;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Promise.resolve(new Response(
  JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } },
));

function containerOf(iface: ConnectInterface, topic: string | undefined): ConnectInterfaceSignal[] | null {
  if (topic === undefined || topic === null) return iface.signals ??= [];
  const t = (iface.topics ?? []).find(x => x.topic === topic);
  return t ? (t.signals ??= []) : null;
}

function mergePatch(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(patch)) {
    const cur = target[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && cur && typeof cur === 'object' && !Array.isArray(cur)) {
      mergePatch(cur as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      target[k] = structuredClone(v);
    }
  }
}

/** Apply one op; returns the result or throws a string error (rejects the batch). */
function applyOp(gw: FakeGateway, op: ConnectConfigOp, index: number): Record<string, unknown> {
  const iface = op.interfaceId ? gw.interfaces.find(i => i.id === op.interfaceId) : undefined;
  switch (op.op) {
    case 'signal.upsert': {
      if (!iface) throw `interface-not-found: '${op.interfaceId}'`;
      const list = containerOf(iface, op.topic);
      if (!list) throw `topic-not-found: '${op.topic}'`;
      const at = list.findIndex(s => s.name === op.name);
      if (at < 0) {
        if (!op.type) throw `type-required: '${op.name}'`;
        const created: ConnectInterfaceSignal = { name: op.name!, type: op.type, protocolAddress: op.protocolAddress ?? '', record: false };
        for (const f of ['dataType', 'comment', 'record', 'subscribeValue', 'pollValue', 'pollCycleMs'] as const) {
          if (op[f] !== undefined) (created as unknown as Record<string, unknown>)[f] = op[f];
        }
        list.push(created);
        return { index, op: op.op, outcome: 'created' };
      }
      const s = list[at] as unknown as Record<string, unknown>;
      const before = JSON.stringify(s);
      let addressKept = false;
      if (op.protocolAddress !== undefined) {
        const mode = op.addressMode ?? 'fillEmpty';
        const take = mode === 'overwrite' || (mode === 'fillEmpty' && !s.protocolAddress);
        if (take) s.protocolAddress = op.protocolAddress;
        else addressKept = s.protocolAddress !== op.protocolAddress;
      }
      for (const f of ['type', 'dataType', 'comment', 'record', 'subscribeValue', 'pollValue', 'pollCycleMs'] as const) {
        if (op[f] !== undefined) s[f] = op[f];
      }
      return { index, op: op.op, outcome: JSON.stringify(s) === before ? 'unchanged' : 'updated', ...(addressKept ? { addressKept } : {}) };
    }
    case 'signal.remove': {
      if (!iface) throw `interface-not-found: '${op.interfaceId}'`;
      const list = containerOf(iface, op.topic);
      if (!list) throw `topic-not-found: '${op.topic}'`;
      const at = list.findIndex(s => s.name === op.name);
      if (at < 0) return { index, op: op.op, outcome: 'unchanged' };
      list.splice(at, 1);
      return { index, op: op.op, outcome: 'removed' };
    }
    case 'interface.patch': {
      if (!iface) throw `interface-not-found: '${op.interfaceId}'`;
      const before = JSON.stringify(iface);
      mergePatch(iface as unknown as Record<string, unknown>, op.patch ?? {});
      return { index, op: op.op, outcome: JSON.stringify(iface) === before ? 'unchanged' : 'updated', id: iface.id };
    }
    case 'interface.add': {
      const body = structuredClone(op.interface!) as ConnectInterface;
      if (gw.interfaces.some(i => i.id === body.id)) throw `interface-exists: '${body.id}'`;
      body.signals ??= [];
      gw.interfaces.push(body);
      return { index, op: op.op, outcome: 'created', id: body.id };
    }
    case 'container.replace': {
      if (!iface) throw `interface-not-found: '${op.interfaceId}'`;
      if (op.topicConfig) {
        const topics = iface.topics ??= [];
        // As CONNECT ConfigOps.ContainerReplace (plan-2595): `topic` names the container to replace, so a
        // Sparkplug container can move to a new derived filter — unless another container already has it.
        const lookup = op.topic ?? op.topicConfig.topic;
        if (lookup !== op.topicConfig.topic && topics.some(t => t.topic === op.topicConfig!.topic)) {
          throw `topic-exists: '${op.topicConfig.topic}' on '${op.interfaceId}'`;
        }
        const at = topics.findIndex(t => t.topic === lookup);
        if (at >= 0) topics[at] = structuredClone(op.topicConfig); else topics.push(structuredClone(op.topicConfig));
        return { index, op: op.op, outcome: at >= 0 ? 'updated' : 'created' };
      }
      iface.signals = structuredClone(op.signals ?? []);
      return { index, op: op.op, outcome: 'updated' };
    }
    case 'mirror.upsert': {
      const rule = structuredClone(op.mirror!);
      if (!rule.id) rule.id = `mr-${(gw.mirrors.length + 1).toString(16).padStart(8, '0')}`;
      const at = gw.mirrors.findIndex(m => m.id === rule.id);
      if (at >= 0) gw.mirrors[at] = rule; else gw.mirrors.push(rule);
      return { index, op: op.op, outcome: at >= 0 ? 'updated' : 'created', id: rule.id };
    }
    case 'mirror.remove': {
      const before = gw.mirrors.length;
      gw.mirrors = gw.mirrors.filter(m => m.id !== op.id);
      return { index, op: op.op, outcome: gw.mirrors.length < before ? 'removed' : 'unchanged', id: op.id };
    }
    case 'mapping.upsert': {
      const m = structuredClone(op.mapping!);
      const at = gw.mappings.findIndex(x => x.sourceSignal === m.sourceSignal && x.destSignal === m.destSignal);
      if (at >= 0) gw.mappings[at] = m; else gw.mappings.push(m);
      return { index, op: op.op, outcome: at >= 0 ? 'updated' : 'created' };
    }
    case 'mapping.remove': {
      const before = gw.mappings.length;
      gw.mappings = gw.mappings.filter(x => !(x.sourceSignal === op.sourceSignal && x.destSignal === op.destSignal));
      return { index, op: op.op, outcome: gw.mappings.length < before ? 'removed' : 'unchanged' };
    }
    default:
      throw `unknown-op: '${(op as { op: string }).op}'`;
  }
}

/** Install the fake as `fetch`. */
export function installFakeGateway(init: Partial<Pick<FakeGateway, 'interfaces' | 'mirrors' | 'mappings' | 'ops' | 'rename' | 'revision' | 'projectScoped' | 'ifMatch' | 'documentLease' | 'webDocument'>> = {}): FakeGateway {
  const gw: FakeGateway = {
    interfaces: structuredClone(init.interfaces ?? []),
    mirrors: structuredClone(init.mirrors ?? []),
    mappings: structuredClone(init.mappings ?? []),
    revision: init.revision ?? 10,
    instance: 'inst-a',
    documentLease: init.documentLease ?? false,
    webDocument: init.webDocument ?? null,
    leaseId: null, leaseDocument: null, heldByOther: false, teardownFailed: false, releaseDelayMs: 0,
    leaseEvents: [],
    async leaseRequest(request) {
      const result = { type: 'lease_result' as const, requestId: 'fake', ok: true };
      if (request.type === 'lease_activate') {
        gw.leaseEvents.push(`activate:${request.documentId}`);
        if (gw.heldByOther) return { ...result, ok: false, reason: 'held-by-other' };
        gw.leaseId = crypto.randomUUID();
        gw.leaseDocument = { projectId: request.projectId, documentId: request.documentId };
        return { ...result, leaseId: gw.leaseId, webDocument: gw.webDocument };
      }
      gw.leaseEvents.push('release');
      if (request.leaseId !== gw.leaseId) return { ...result, ok: false, reason: 'not-owner' };
      if (gw.releaseDelayMs) await new Promise(resolve => setTimeout(resolve, gw.releaseDelayMs));
      if (gw.teardownFailed) return { ...result, ok: false, reason: 'teardown-failed' };
      gw.leaseEvents.push('stopped');
      gw.leaseId = null; gw.leaseDocument = null;
      return result;
    },
    ops: init.ops ?? true,
    rename: init.rename ?? true,
    calls: [],
    failOps: [],
    loseRenameAnswer: false,
    renameStatus: new Map(),
    renameResults: new Map(),
    forgetRenames() { gw.renameResults.clear(); gw.renameStatus.clear(); },
    breakOpsBody: 0,
    afterRenameCommit: null,
    bump() { gw.revision++; },
    projectScoped: init.projectScoped ?? false,
    ifMatch: init.ifMatch ?? true,
    webSocket: { port: 7000, enabled: true },
    passwords: new Map(),
    putConfigDelayMs: 0,
    configPuts() { return gw.calls.filter(c => c.method === 'PUT' && c.path === '/config').map(c => c.body); },
    opsCalls() {
      return gw.calls.filter(c => c.method === 'POST' && c.path === '/config/ops')
        .map(c => c.body as { expectedRevision?: number; expectedInstance?: string; ops: ConnectConfigOp[] });
    },
  };
  const rev = () => ({ 'X-Config-Revision': String(gw.revision), 'X-Config-Instance': gw.instance });
  /** Write-answer headers: phase 1 stamps every write; an older gateway does not. */
  const wrev = () => { if (gw.leaseId) gw.webDocument = gw.leaseDocument; return gw.ifMatch ? rev() : {}; };

  vi.spyOn(globalThis, 'fetch').mockImplementation((url, init2) => {
    const u = new URL(typeof url === 'string' ? url : url.toString());
    const path = u.pathname;
    const method = init2?.method ?? 'GET';
    const body = typeof init2?.body === 'string' && init2.body ? JSON.parse(init2.body) : undefined;
    const ifMatch = new Headers(init2?.headers).get('If-Match');
    const leaseId = new Headers(init2?.headers).get('X-Connect-Lease');
    gw.calls.push({ method, path, body, ifMatch, leaseId });
    if (gw.leaseId && method !== 'GET' && (path.startsWith('/config') || path.startsWith('/signals')) && leaseId !== gw.leaseId) {
      return json({ error: 'lease-required' }, 409);
    }

    // plan-2284 phase 1: the store precondition, checked before any write route runs.
    const isWrite = method !== 'GET' && (path.startsWith('/config') || /^\/discover\/[^/]+\/bind$/.test(path))
      && !(path === '/config/signals/rename' && (body as { preview?: boolean } | undefined)?.preview === true)
      && !path.startsWith('/config/profiles');
    if (isWrite && gw.ifMatch && ifMatch && ifMatch !== `${gw.instance}:${gw.revision}`) {
      return json({ code: 'revision-mismatch', scope: 'store', revision: gw.revision, instance: gw.instance }, 409, rev());
    }

    if (method === 'GET' && path === '/health') return json({ status: 'ok', version: '1.9.0', build: 53, capabilities: { documentLease: gw.documentLease } });
    if (method === 'GET' && path === '/status') return json({ interfaces: [], capabilities: { documentLease: gw.documentLease } });
    if (method === 'GET' && path === '/config/profiles') {
      return json({ active: null, projectScoped: gw.projectScoped, profiles: [] });
    }
    if (path.startsWith('/config/profiles')) return json({ success: true });
    if (method === 'GET' && path === '/config') {
      const view = structuredClone(gw.interfaces) as unknown as Array<Record<string, unknown>>;
      for (const i of view) if (gw.passwords.has(String(i.id))) i.password = null;
      return json({ interfaces: view, mirrors: gw.mirrors, mappings: gw.mappings, webSocket: gw.webSocket, interfaceSecrets: [], webDocument: gw.webDocument }, 200, rev());
    }
    if (method === 'PUT' && path === '/config') {
      const req = body as { interfaces?: ConnectInterface[]; mirrors?: ConnectMirrorRule[]; mappings?: ConnectSignalMapping[]; webSocket?: Record<string, unknown> };
      gw.interfaces = structuredClone(req.interfaces ?? []);
      // Login fields null / missing = keep (ConfigStore.PreserveOmittedCredentials): the fake keeps
      // them in `passwords` and never shows them.
      for (const i of gw.interfaces as unknown as Array<Record<string, unknown>>) {
        if (typeof i.password === 'string' && i.password !== '') gw.passwords.set(String(i.id), i.password);
        delete i.password;
      }
      gw.mirrors = structuredClone(req.mirrors ?? []);
      gw.mappings = structuredClone(req.mappings ?? []);
      gw.webSocket = structuredClone(req.webSocket ?? { port: 0 });
      gw.revision++;
      const answer = json({ success: true, revision: gw.revision, instance: gw.instance }, 200, wrev());
      if (gw.putConfigDelayMs > 0) {
        const ms = gw.putConfigDelayMs;
        gw.putConfigDelayMs = 0;
        return new Promise(r => setTimeout(() => r(answer), ms));
      }
      return answer;
    }
    if (method === 'PUT' && /^\/config\/interfaces\/[^/]+\/allow-web-to-plc$/.test(path)) {
      const id = decodeURIComponent(path.split('/')[3]);
      const iface = gw.interfaces.find(i => i.id === id);
      if (!iface) return json({ code: 'not-found' }, 404, wrev());
      (iface as unknown as Record<string, unknown>).allowWebToPlc = (body as { allow: boolean }).allow;
      gw.revision++;
      return json({ success: true }, 200, wrev());
    }
    if (method === 'POST' && path === '/config/interfaces') {
      const created = structuredClone(body as ConnectInterface);
      created.signals ??= [];
      gw.interfaces.push(created);
      gw.revision++;
      return json(created, 201, wrev());
    }
    if (method === 'DELETE' && path.startsWith('/config/interfaces/')) {
      const id = decodeURIComponent(path.slice('/config/interfaces/'.length));
      gw.interfaces = gw.interfaces.filter(i => i.id !== id);
      gw.revision++;
      return json({ success: true }, 200, wrev());
    }

    if (method === 'GET' && path === '/config/interfaces') return json(gw.interfaces, 200, rev());
    if (method === 'GET' && path === '/config/mirrors') return json(gw.mirrors, 200, rev());
    if (method === 'GET' && path === '/config/mappings') return json(gw.mappings, 200, rev());

    if (path === '/config/ops' && method === 'POST') {
      if (!gw.ops) return json({ error: 'not found' }, 404);
      const fail = gw.failOps.shift();
      if (fail) return json(fail.body, fail.status, rev());
      const req = body as { expectedRevision?: number; expectedInstance?: string; ops: ConnectConfigOp[] };
      if ((req.expectedRevision !== undefined && req.expectedRevision !== gw.revision)
        || (req.expectedInstance !== undefined && req.expectedInstance !== gw.instance)) {
        return json({ code: 'revision-conflict', error: 'changed', revision: gw.revision, instance: gw.instance }, 409, rev());
      }
      const snapshot = structuredClone({ i: gw.interfaces, m: gw.mirrors, p: gw.mappings });
      const results: Record<string, unknown>[] = [];
      const errors: string[] = [];
      req.ops.forEach((op, i) => {
        try { results.push(applyOp(gw, op, i)); } catch (e) { errors.push(`ops[${i}] ${op.op}: ${String(e)}`); results.push({ index: i, op: op.op, outcome: 'error', error: String(e) }); }
      });
      if (errors.length > 0) {
        gw.interfaces = snapshot.i; gw.mirrors = snapshot.m; gw.mappings = snapshot.p;
        return json({ code: 'ops-rejected', error: 'rejected', errors, results, revision: gw.revision, instance: gw.instance }, 400, rev());
      }
      const changed = JSON.stringify(snapshot) !== JSON.stringify({ i: gw.interfaces, m: gw.mirrors, p: gw.mappings });
      if (changed) gw.revision++;
      if (gw.breakOpsBody > 0) {
        gw.breakOpsBody--;
        // The commit happened; the connection drops while the body is read.
        const broken = new ReadableStream<Uint8Array>({ start(c) { c.error(new TypeError('network error')); } });
        return Promise.resolve(new Response(broken, { status: 200, headers: { 'Content-Type': 'application/json', ...rev() } }));
      }
      return json({ outcome: changed ? 'committed' : 'unchanged', revision: gw.revision, instance: gw.instance, results, warnings: [] }, 200, rev());
    }

    if (path === '/config/signals/rename' && method === 'POST') {
      if (!gw.rename) return json({ error: 'not found' }, 404);
      const r = body as { oldName: string; newName: string; preview: boolean; operationId: string | null; renameRevision: string | null };
      const all = gw.interfaces.flatMap(i => [...(i.signals ?? []), ...(i.topics ?? []).flatMap(t => t.signals ?? [])]);
      // Idempotent by operation id (checked first, as SignalRenameOperations does): a repeated apply gets the first outcome.
      const remembered = !r.preview && r.operationId ? gw.renameResults.get(r.operationId) : undefined;
      if (remembered) return json(remembered.body, remembered.status);
      if (all.some(s => s.name === r.newName)) return json({ code: 'name-collision', renameRevision: 'h1' }, 409);
      if (r.preview) {
        return json({ operationId: null, status: 'preview', renameRevision: `h${gw.revision}`, changedInterfaces: [], changedMappings: 0, wireChanges: [], inactiveProfiles: [], storeRenamed: false, liveInGateway: false });
      }
      if (r.renameRevision !== `h${gw.revision}`) {
        const refused = { status: 409, body: { code: 'revision-mismatch', renameRevision: `h${gw.revision}` } };
        if (r.operationId) { gw.renameResults.set(r.operationId, refused); gw.renameStatus.set(r.operationId, 'rejected'); }
        return json(refused.body, refused.status);
      }
      for (const s of all) if (s.name === r.oldName) s.name = r.newName;
      gw.revision++;
      const committed = {
        status: 200,
        body: {
          operationId: r.operationId, status: 'committed', renameRevision: `h${gw.revision}`,
          changedInterfaces: [{ id: gw.interfaces[0]?.id }], changedMappings: 0, wireChanges: [], inactiveProfiles: [],
          storeRenamed: true, liveInGateway: true, storeRevision: gw.revision, instance: gw.instance,
        },
      };
      if (r.operationId) { gw.renameStatus.set(r.operationId, 'committed'); gw.renameResults.set(r.operationId, committed); }
      gw.afterRenameCommit?.();
      if (gw.loseRenameAnswer) { gw.loseRenameAnswer = false; return Promise.reject(new TypeError('Failed to fetch')); }
      return json(committed.body, committed.status, wrev());
    }
    if (path.startsWith('/config/signals/rename/') && method === 'GET') {
      const id = decodeURIComponent(path.slice('/config/signals/rename/'.length));
      return json({ status: gw.renameStatus.get(id) ?? 'unknown' });
    }

    if (method === 'PUT' && path.startsWith('/config/interfaces/')) {
      const id = decodeURIComponent(path.slice('/config/interfaces/'.length));
      gw.interfaces = gw.interfaces.map(i => (i.id === id ? structuredClone(body as ConnectInterface) : i));
      gw.revision++;
      return json({ success: true }, 200, wrev());
    }
    if (method === 'PUT' && path === '/config/mirrors') { gw.mirrors = structuredClone(body); gw.revision++; return json({ success: true }, 200, wrev()); }
    if (method === 'PUT' && path === '/config/mappings') { gw.mappings = structuredClone(body); gw.revision++; return json({ success: true }, 200, wrev()); }
    if (path === '/signals/validate') return json({ checked: false, valid: true });
    return json({}, 404);
  });
  return gw;
}
