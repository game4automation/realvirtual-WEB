// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2284 §9 (Browser/Store) — WEB owns the model's CONNECT file, CONNECT is the runtime.
 *
 * Against the in-memory CONNECT of `_connect-ops-fake-gateway.ts` (phase-1 revision contract) and an
 * in-memory project backend with revision CAS:
 *  - load: push when projectScoped=false, never when true (F9); the conflict dialog contract (R2 #7)
 *    incl. a gateway that moves between the check and the load (F2); keep → file, read-only → refused;
 *  - write-back after every writer of the §2.4 matrix (interface.patch, signal.upsert, allow-web-to-plc,
 *    legacy PUT, signal rename) with `If-Match` on every write;
 *  - conflicts: file (expectedRevision) and gateway (foreign revision) → visible, nothing written;
 *  - read-only → notice, no write; no write-back after a pure push, no push after an own write-back;
 *  - lifecycle (R2 #6): slow commit, timeout/abort, document switch, beforeunload;
 *  - the cross-tab lock key and the revision check inside it (R2 #3);
 *  - credentials never in the write; an old gateway → writes refused visibly (R2 #1);
 *  - `connect.configLoad` through the registry: same answer for UI and MCP, class destructive.
 */

import { connectRestFetch } from '../src/core/hmi/connect-rest';
import { getConnectLease, setConnectLeaseTransport, connectModelValuesAllowed, connectLeaseReason,
  LEASE_HELD_ELSEWHERE, LEASE_STOP_FAILED, NO_DOCUMENT_CONFIG, connectLeaseSocketClosed, transitionConnectDocument } from '../src/core/hmi/connect-document-lease';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeGateway, type FakeGateway } from './_connect-ops-fake-gateway';
import {
  applyConnectConfigOps,
  connectToServer,
  fetchInterfaces,
  getConnectBridges,
  getConnectSnapshot,
  installConnectActiveDocumentNotifier,
  renameSignal,
  putMirrors, putMappings, activateProfile,
  saveProfile,
  setAllowWebToPlc,
  setServerUrl,
  uninstallConnectActiveDocumentNotifier,
  updateInterface,
  _resetConnectStore,
  type ConnectInterface,
} from '../src/core/hmi/connect-store';
import {
  ConnectConfigWriteRefusedError,
  getConnectFileStatus,
} from '../src/core/hmi/connect-file-status';
import {
  connectFileStatusText,
  FILE_CHANGED_ELSEWHERE,
  GATEWAY_CHANGED_ELSEWHERE,
  PROJECT_READ_ONLY,
  READ_ONLY_NOTICE,
} from '../src/core/hmi/connect-file-texts';
import {
  flushConnectFile,
  getLinkedConnectFile,
  hasPendingConnectFileWrite,
  installConnectFileLifecycle,
  runConnectConfigLoad,
  syncConnectFileToContext,
  _resetConnectFileSync,
  type ConnectConfigLoadResult,
} from '../src/core/hmi/connect-file-sync';
import { getProjectStore, resetProjectStore, type ProjectSnapshot } from '../src/core/project/project-store';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import {
  CONNECT_CONFIG_LOAD_COMMAND,
  createConnectCommandDescriptors,
  ensureConnectCommandsRegistered,
} from '../src/core/hmi/connect-commands';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import type { RvDocumentEntry, RvProject } from '../src/core/project/rv-project-types';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { documentBase, setOpenDocumentBase } from '../src/core/editor/active-asset-store';

const GW = 'http://gw.test:5100';
/** The registry needs a viewer for scope-'none' commands; configLoad never touches it. */
const FAKE_VIEWER = { modes: { activeMode: '' } } as unknown as import('../src/core/rv-viewer').RVViewer;
const REF = 'models/test-line.connect.json';

const FILE = {
  $schema: 'rv-connect-config/1.0',
  Name: 'TestLine',
  Customer: 'kept',
  Interfaces: [{
    Id: 's7-1', Type: 'S7', Enabled: true, IpAddress: '192.168.0.10', Rack: 0, Slot: 1, AllowWebToPlc: false,
    Signals: [{ ProtocolAddress: '%Q0.0', Name: 'Run', Type: 'PLCOutputBool', DataType: 'Bool' }],
  }],
  Mirrors: [],
  Mappings: [],
};

const enc = (v: unknown) => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

interface MemBackend extends ProjectBackend {
  files: Map<string, Uint8Array>;
  revs: Map<string, string>;
  writes: Array<{ path: string; expected: unknown }>;
  /** Another tab / editor writes the file. */
  external(path: string, content: unknown): void;
  /** Delay of the next write (ms), honouring the abort signal. */
  writeDelayMs: number;
}

/** An in-memory project backend with revision CAS. `shared` = a second instance on the same files. */
function memBackend(writable = true, shared?: MemBackend): MemBackend {
  let seq = 0;
  const files = shared?.files ?? new Map<string, Uint8Array>([[REF, enc(FILE)]]);
  const revs = shared?.revs ?? new Map<string, string>([[REF, 'r0']]);
  const b = {
    id: shared ? 'mem-b' : 'mem-a',
    kind: 'folder',
    writable,
    files,
    revs,
    writes: [] as Array<{ path: string; expected: unknown }>,
    writeDelayMs: 0,
    external(path: string, content: unknown) { files.set(path, enc(content)); revs.set(path, `ext${++seq}`); },
    async readDocument(ref: string | { path: string }) {
      const path = typeof ref === 'string' ? ref : ref.path;
      const bytes = files.get(path);
      return bytes ? { bytes, meta: { id: '', name: '', path }, revision: revs.get(path) } : null;
    },
    async writeDocument(ref: string | { path: string }, bytes: Uint8Array, opts: { expectedRevision: unknown; signal?: AbortSignal }) {
      const path = typeof ref === 'string' ? ref : ref.path;
      b.writes.push({ path, expected: opts.expectedRevision });
      if (b.writeDelayMs > 0) {
        const ms = b.writeDelayMs;
        b.writeDelayMs = 0;
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, ms);
          opts.signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
        });
      }
      if (opts.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (opts.expectedRevision !== 'any' && opts.expectedRevision !== revs.get(path)) {
        throw Object.assign(new Error('revision conflict'), { name: 'SceneRevisionConflictError' });
      }
      files.set(path, bytes);
      revs.set(path, `w${++seq}${b.id}`);
      return { revision: revs.get(path) };
    },
  };
  return b as unknown as MemBackend;
}

const S7_LIVE: ConnectInterface = {
  id: 's7-1', type: 'S7', enabled: true, ipAddress: '192.168.0.10', rack: 0, slot: 1, allowWebToPlc: false,
  signals: [{ protocolAddress: '%Q0.0', name: 'Run', type: 'PLCOutputBool', dataType: 'Bool', record: false }],
} as unknown as ConnectInterface;

let gw: FakeGateway;
let backend: MemBackend;
let docs: RvDocumentEntry[];

function stubProject(b: MemBackend, documents: RvDocumentEntry[], writable = true): void {
  const store = getProjectStore();
  const project = { id: 'proj-1', name: 'Linie', documents } as unknown as RvProject;
  vi.spyOn(store, 'getBackend').mockReturnValue(b as unknown as ProjectBackend);
  vi.spyOn(store, 'getSnapshot').mockReturnValue({
    documents, project, folderName: 'Linie', writable, diskError: null, diskPending: false,
    warnings: [], backendKind: 'folder', models: [], restoreFailure: null,
  } as unknown as ProjectSnapshot);
}

function doc(id: string, connectRef: string | null, tier = 'user'): RvDocumentEntry {
  return { id, path: `models/${id}.glb`, name: id, tier, ...(connectRef ? { connectRef } : {}) } as unknown as RvDocumentEntry;
}

async function connect(init: Parameters<typeof installFakeGateway>[0] = {}): Promise<void> {
  gw = installFakeGateway(init);
  setServerUrl(GW);
  await connectToServer({ explicit: true });
  expect(getConnectSnapshot().state).toBe('connected');
}

/** What the rename coordinator awaits (the seam the lazy module installs). */
const settleConnectFile = () => flushConnectFile(9000);
const fileJson = () => JSON.parse(dec(backend.files.get(REF)!)) as typeof FILE;
const writesWithIfMatch = () => gw.calls.filter(c => c.method !== 'GET' && c.path.startsWith('/config') && c.path !== '/config/profiles');

beforeEach(() => {
  _resetConnectStore();
  _resetConnectFileSync();
  resetProjectStore();
  setOpenDocumentBase(null);
  backend = memBackend();
  docs = [doc('d1', REF), doc('d2', null)];
  stubProject(backend, docs);
});

afterEach(() => {
  vi.useRealTimers();
  uninstallConnectActiveDocumentNotifier();
  _resetConnectFileSync();
  _resetConnectStore();
  resetProjectStore();
  vi.restoreAllMocks();
});

async function loadLinked(init: Parameters<typeof installFakeGateway>[0] = {}): Promise<ConnectConfigLoadResult> {
  await connect(init);
  const result = await runConnectConfigLoad({ document: 'd1' });
  expect('loaded' in result && result.loaded).toBe(true);
  await fetchInterfaces();
  return result;
}

describe('load (push)', () => {
  it('an empty projectless gateway is loaded from the file with If-Match; GET /config = file content', async () => {
    await connect();
    const result = await runConnectConfigLoad({ document: 'd1' });
    expect(result).toMatchObject({ loaded: true, outcome: 'load', ref: REF, readOnly: false });
    const put = gw.calls.find(c => c.method === 'PUT' && c.path === '/config')!;
    expect(put.ifMatch).toBe('inst-a:10');
    expect(gw.interfaces.map(i => i.id)).toEqual(['s7-1']);
    expect(gw.interfaces[0].signals[0].name).toBe('Run');
    expect(gw.webSocket).toEqual({ port: 7000, enabled: true }); // the gateway's own settings survive
    const s = getConnectFileStatus();
    expect(s.pushMode).toBe(true);
    expect(connectFileStatusText(s)).toBe(`Configuration: ${REF} · Saved`);
    // No write-back after a pure push.
    await flushConnectFile();
    expect(backend.writes).toHaveLength(0);
  });

  it('a project-scoped gateway is never pushed to (F9)', async () => {
    await connect({ projectScoped: true });
    const result = await runConnectConfigLoad({ document: 'd1' });
    expect(result).toMatchObject({ skipped: true });
    expect(gw.configPuts()).toHaveLength(0);
    expect(getConnectFileStatus().pushMode).toBe(false);
  });

  it('a gateway that already runs the file is linked without sending anything', async () => {
    await connect({ interfaces: [S7_LIVE] });
    const result = await runConnectConfigLoad({ document: 'd1' });
    expect(result).toMatchObject({ loaded: true, outcome: 'unchanged' });
    expect(gw.configPuts()).toHaveLength(0);
  });

  it('a differing, non-empty gateway answers the structured conflict; load + confirm loads (R2 #7)', async () => {
    await connect({ interfaces: [{ ...S7_LIVE, ipAddress: '10.0.0.1' } as ConnectInterface] });
    const c = await runConnectConfigLoad({ document: 'd1' });
    expect(c).toMatchObject({ conflict: true, document: 'd1', ref: REF, fileRevision: 'r0', gatewayRevision: 'inst-a:10', actions: ['load', 'keep'] });
    expect((c as { diffSummary: string }).diffSummary).toMatch(/different: s7-1/);
    expect(gw.configPuts()).toHaveLength(0);
    expect(getConnectFileStatus().conflict).not.toBeNull();

    const done = await runConnectConfigLoad({ document: 'd1', action: 'load', confirm: { fileRevision: 'r0', gatewayRevision: 'inst-a:10' } });
    expect(done).toMatchObject({ loaded: true, outcome: 'load' });
    expect(gw.interfaces[0].ipAddress).toBe('192.168.0.10');
    expect(getConnectFileStatus().conflict).toBeNull();
  });

  it('the gateway changes between the check and the load → asked again, nothing loaded (F2)', async () => {
    await connect({ interfaces: [{ ...S7_LIVE, ipAddress: '10.0.0.1' } as ConnectInterface] });
    await runConnectConfigLoad({ document: 'd1' });
    gw.bump(); // a foreign write
    const again = await runConnectConfigLoad({ document: 'd1', action: 'load', confirm: { fileRevision: 'r0', gatewayRevision: 'inst-a:10' } });
    expect(again).toMatchObject({ conflict: true, gatewayRevision: 'inst-a:11' });
    expect(gw.configPuts()).toHaveLength(0);
  });

  it('a gateway that moves during the PUT (409 store mismatch) is asked again', async () => {
    await connect();
    const realFetch = vi.mocked(globalThis.fetch).getMockImplementation()!;
    let once = true;
    vi.mocked(globalThis.fetch).mockImplementation((url, init) => {
      if (once && String(url).endsWith('/config') && init?.method === 'PUT') { once = false; gw.interfaces = [S7_LIVE]; gw.bump(); }
      return realFetch(url, init);
    });
    const result = await runConnectConfigLoad({ document: 'd1' });
    // The gateway now runs what the file says → linked unchanged on the second look.
    expect(result).toMatchObject({ loaded: true, outcome: 'unchanged' });
  });

  it('keep gateway and save to file writes the gateway state into the file (adoption path)', async () => {
    await connect({ interfaces: [{ ...S7_LIVE, ipAddress: '10.0.0.1' } as ConnectInterface] });
    const c = await runConnectConfigLoad({ document: 'd1' }) as { fileRevision: string; gatewayRevision: string };
    const kept = await runConnectConfigLoad({ document: 'd1', action: 'keep', confirm: c });
    expect(kept).toMatchObject({ loaded: true, outcome: 'keep', saved: { ok: true } });
    expect(gw.configPuts()).toHaveLength(0);
    const f = fileJson();
    expect(f.Interfaces[0].IpAddress).toBe('10.0.0.1');
    expect(f.Customer).toBe('kept'); // foreign keys survive (documents-projects R5)
    expect(backend.writes[0].expected).toBe('r0'); // CAS (documents-projects R6)
  });

  it('read-only project: load allowed, keep refused with the shared reason, no write-back', async () => {
    backend = memBackend(false);
    stubProject(backend, docs, false);
    await connect({ interfaces: [{ ...S7_LIVE, ipAddress: '10.0.0.1' } as ConnectInterface] });
    const c = await runConnectConfigLoad({ document: 'd1' }) as { actions: string[]; keepDisabledReason: string; fileRevision: string; gatewayRevision: string };
    expect(c.actions).toEqual(['load']);
    expect(c.keepDisabledReason).toBe(PROJECT_READ_ONLY);
    await expect(runConnectConfigLoad({ document: 'd1', action: 'keep', confirm: c })).rejects.toThrow(PROJECT_READ_ONLY);
    await runConnectConfigLoad({ document: 'd1', action: 'load', confirm: c });
    await fetchInterfaces();
    await updateInterface('s7-1', { ipAddress: '10.9.9.9' });
    expect(await settleConnectFile()).toEqual({ ok: false, reason: READ_ONLY_NOTICE });
    expect(backend.writes).toHaveLength(0);
    expect(getConnectFileStatus().readOnly).toBe(true);
  });

  it('a file credential reference refuses that interface visibly (F5)', async () => {
    backend.external(REF, { ...FILE, Interfaces: [{ ...FILE.Interfaces[0], Password: { $secretRef: 'plc' } }] });
    await connect();
    const result = await runConnectConfigLoad({ document: 'd1' });
    expect((result as { refused: unknown[] }).refused).toHaveLength(1);
    expect(getConnectFileStatus().refused[0].interfaceId).toBe('s7-1');
    expect(gw.interfaces).toHaveLength(0);
  });
});

describe('write-back — every writer of the §2.4 matrix', () => {
  it('interface.patch (ops) → If-Match, file updated, status Saved', async () => {
    await loadLinked();
    await updateInterface('s7-1', { ipAddress: '10.1.1.1' });
    expect((await settleConnectFile())).toEqual({ ok: true });
    expect(fileJson().Interfaces[0].IpAddress).toBe('10.1.1.1');
    expect(writesWithIfMatch().length).toBeGreaterThan(1);
    expect(writesWithIfMatch().every(c => !!c.ifMatch)).toBe(true);
    expect(getConnectFileStatus().state).toBe('saved');
  });

  it('signal.upsert → file updated', async () => {
    await loadLinked();
    await applyConnectConfigOps([{ op: 'signal.upsert', interfaceId: 's7-1', name: 'Stop', type: 'PLCOutputBool', protocolAddress: '%Q0.1', dataType: 'Bool' }]);
    await settleConnectFile();
    expect(fileJson().Interfaces[0].Signals.map(s => s.Name)).toEqual(['Run', 'Stop']);
  });

  it('allow-web-to-plc → file updated (AllowWebToPlc travels with the project)', async () => {
    await loadLinked();
    const r = await setAllowWebToPlc('s7-1', 'cfg-1', true);
    expect(r.kind).toBe('ok');
    await settleConnectFile();
    expect(fileJson().Interfaces[0].AllowWebToPlc).toBe(true);
    const put = gw.calls.find(c => c.path.endsWith('/allow-web-to-plc'))!;
    expect(put.ifMatch).toMatch(/^inst-a:\d+$/);
  });

  it('legacy PUT /config/interfaces/{id} (gateway without ops) → file updated', async () => {
    await loadLinked({ ops: false });
    await updateInterface('s7-1', { ipAddress: '10.2.2.2' });
    await settleConnectFile();
    expect(fileJson().Interfaces[0].IpAddress).toBe('10.2.2.2');
    expect(gw.calls.find(c => c.method === 'PUT' && c.path === '/config/interfaces/s7-1')!.ifMatch).toBeTruthy();
  });

  it('signal rename (apply) → file updated; the preview is not a write', async () => {
    await loadLinked();
    const preview = await renameSignal('Run', 'Go', null, true);
    expect(preview.kind).toBe('ok');
    expect(gw.calls.find(c => c.path === '/config/signals/rename' && (c.body as { preview: boolean }).preview)!.ifMatch).toBeNull();
    const rev = preview.kind === 'ok' ? preview.result.renameRevision : null;
    const applied = await renameSignal('Run', 'Go', rev, false, 'op-1');
    expect(applied.kind).toBe('ok');
    expect(await settleConnectFile()).toEqual({ ok: true });
    expect(fileJson().Interfaces[0].Signals[0].Name).toBe('Go');
  });

  it('a burst of writes is ONE serial write-back (debounce, coalescing)', async () => {
    await loadLinked();
    await updateInterface('s7-1', { ipAddress: '10.0.0.2' });
    await updateInterface('s7-1', { ipAddress: '10.0.0.3' });
    await updateInterface('s7-1', { ipAddress: '10.0.0.4' });
    await settleConnectFile();
    expect(backend.writes).toHaveLength(1);
    expect(fileJson().Interfaces[0].IpAddress).toBe('10.0.0.4');
  });

  it('credentials never reach the file', async () => {
    await loadLinked();
    gw.passwords.set('s7-1', 'plc-secret');
    (gw.interfaces[0] as unknown as Record<string, unknown>).username = 'operator';
    await updateInterface('s7-1', { ipAddress: '10.3.3.3' });
    await settleConnectFile();
    const text = dec(backend.files.get(REF)!);
    expect(text).not.toMatch(/plc-secret|operator|Password|Username/);
  });

  it('profile writes are refused in push mode (hidden there, Entscheidungs-Log)', async () => {
    await loadLinked();
    await expect(saveProfile('x')).rejects.toBeInstanceOf(ConnectConfigWriteRefusedError);
    expect(gw.calls.some(c => c.path === '/config/profiles' && c.method === 'POST')).toBe(false);
  });
});

describe('conflicts → visible, nothing overwritten', () => {
  it('file changed elsewhere (revision) → Not saved, file untouched', async () => {
    await loadLinked();
    backend.external(REF, { ...FILE, Name: 'EditedByHand' });
    await updateInterface('s7-1', { ipAddress: '10.4.4.4' });
    expect(await settleConnectFile()).toEqual({ ok: false, reason: FILE_CHANGED_ELSEWHERE });
    expect(fileJson().Name).toBe('EditedByHand');
    expect(connectFileStatusText(getConnectFileStatus())).toBe(`Configuration: ${REF} · Not saved: ${FILE_CHANGED_ELSEWHERE}`);
  });

  it('gateway changed elsewhere before an own write → 409, writes blocked, file untouched, decision offered again', async () => {
    await loadLinked();
    gw.interfaces[0].ipAddress = '172.16.0.1'; // another tab / the tray wrote
    gw.bump();
    await expect(updateInterface('s7-1', { ipAddress: '10.5.5.5' })).rejects.toThrow();
    await vi.waitFor(() => expect(getConnectFileStatus().writesBlocked).toMatch(GATEWAY_CHANGED_ELSEWHERE));
    expect(backend.writes).toHaveLength(0);
    // Further writes are refused before they leave.
    await expect(updateInterface('s7-1', { ipAddress: '10.6.6.6' })).rejects.toBeInstanceOf(ConnectConfigWriteRefusedError);
  });

  it('gateway changed elsewhere between an own write and the write-back → Not saved, never adopted', async () => {
    await loadLinked();
    await updateInterface('s7-1', { ipAddress: '10.7.7.7' });
    gw.bump();
    expect(await settleConnectFile()).toEqual({ ok: false, reason: GATEWAY_CHANGED_ELSEWHERE });
    expect(backend.writes).toHaveLength(0);
    expect(getLinkedConnectFile()!.chain.revision).toBe(gw.revision - 1);
  });
});

describe('cross-tab lock (R2 #3)', () => {
  it('runs the write under navigator.locks with the file key and re-checks the revision inside it', async () => {
    await loadLinked();
    const locks = (navigator as Navigator & { locks?: LockManager }).locks;
    expect(locks).toBeTruthy();
    const spy = vi.spyOn(locks!, 'request');
    // A second, independent backend instance (another tab) on the same files holds the lock and writes.
    const other = memBackend(true, backend);
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let wrote!: () => void;
    const written = new Promise<void>(r => { wrote = r; });
    const otherDone = locks!.request(`rv-connect-file:proj-1:${REF}`, async () => {
      await other.writeDocument(REF, enc({ ...FILE, Name: 'OtherTab' }), { expectedRevision: 'r0' } as never);
      wrote();
      await held;
    });
    await written;
    await updateInterface('s7-1', { ipAddress: '10.8.8.8' });
    const settled = settleConnectFile();
    await new Promise(r => setTimeout(r, 500));
    // This tab's job waits for the other tab's lock: nothing written meanwhile.
    expect(backend.writes).toHaveLength(0);
    release();
    await otherDone;
    expect(await settled).toEqual({ ok: false, reason: FILE_CHANGED_ELSEWHERE });
    expect(fileJson().Name).toBe('OtherTab');
    expect(spy.mock.calls.some(c => c[0] === `rv-connect-file:proj-1:${REF}`)).toBe(true);
  });
});

describe('lifecycle (R2 #6)', () => {
  it('slow commit: settle waits for the real commit', async () => {
    await loadLinked();
    backend.writeDelayMs = 200;
    await updateInterface('s7-1', { ipAddress: '10.9.0.1' });
    expect(await settleConnectFile()).toEqual({ ok: true });
    expect(fileJson().Interfaces[0].IpAddress).toBe('10.9.0.1');
  });

  it('timeout: a write that does not finish is aborted and reported, nothing written', async () => {
    await loadLinked();
    backend.writeDelayMs = 5000;
    await updateInterface('s7-1', { ipAddress: '10.9.0.2' });
    const r = await flushConnectFile(300);
    expect(r).toMatchObject({ ok: false });
    await vi.waitFor(() => expect(getConnectFileStatus().state).toBe('not-saved'));
    expect(fileJson().Interfaces[0].IpAddress).toBe('192.168.0.10');
  });

  it('document switch during an open job: flushed into the OLD file first, then unlinked', async () => {
    await loadLinked();
    await updateInterface('s7-1', { ipAddress: '10.9.0.3' });
    expect(hasPendingConnectFileWrite()).toBe(true);
    await syncConnectFileToContext({ projectId: 'proj-1', docId: 'd2', ref: null });
    expect(fileJson().Interfaces[0].IpAddress).toBe('10.9.0.3');
    expect(getLinkedConnectFile()).toBeNull();
    expect(getConnectFileStatus().pushMode).toBe(false);
  });

  it('switch while the GET of the write-back runs: the job is dropped, nothing written into the next link', async () => {
    await loadLinked();
    const realFetch = vi.mocked(globalThis.fetch).getMockImplementation()!;
    let switched = false;
    vi.mocked(globalThis.fetch).mockImplementation(async (url, init) => {
      if (!switched && String(url).endsWith('/config') && (init?.method ?? 'GET') === 'GET' && getLinkedConnectFile()) {
        switched = true;
        _resetConnectFileSync(); // the identity is gone while the GET is on the wire
      }
      return realFetch(url, init);
    });
    await updateInterface('s7-1', { ipAddress: '10.9.0.4' });
    await new Promise(r => setTimeout(r, 400));
    expect(switched).toBe(true);
    expect(backend.writes).toHaveLength(0);
  });

  it('beforeunload warns while a write is open', async () => {
    const uninstall = installConnectFileLifecycle();
    await loadLinked();
    await updateInterface('s7-1', { ipAddress: '10.9.0.5' });
    const ev = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent;
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    await settleConnectFile();
    const ev2 = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent;
    window.dispatchEvent(ev2);
    expect(ev2.defaultPrevented).toBe(false);
    uninstall();
  });
});

describe('no circle push ↔ write-back (both directions)', () => {
  it('opening the document pushes once; the own write-back (a file write) does not push again', async () => {
    await connect();
    installConnectActiveDocumentNotifier();
    setOpenDocumentBase(documentBase('d1', 'd1', 'models/d1.glb'));
    getProjectStore().notifyProjectChanged();
    await vi.waitFor(() => expect(getLinkedConnectFile()).not.toBeNull());
    expect(gw.configPuts()).toHaveLength(1);
    await fetchInterfaces();
    await updateInterface('s7-1', { ipAddress: '10.10.10.10' });
    await settleConnectFile();
    // The write-back went through the store's notifier path in the real app; here it is announced by hand.
    getProjectStore().notifyProjectChanged();
    await new Promise(r => setTimeout(r, 50));
    expect(gw.configPuts()).toHaveLength(1);
    expect(backend.writes).toHaveLength(1);
  });
});

describe('lazy seams (Thomas 2026-11-07: nothing of plan-2284 on the startup path)', () => {
  it('push mode installs the write hook and the rename settle; unlink removes both', async () => {
    await loadLinked();
    await updateInterface('s7-1', { ipAddress: '10.11.11.11' });
    expect(gw.calls.filter(c => c.method !== 'GET' && c.path.startsWith('/config')).every(c => !!c.ifMatch)).toBe(true);
    _resetConnectFileSync();
    const before = gw.calls.length;
    await updateInterface('s7-1', { ipAddress: '10.12.12.12' });
    expect(gw.calls.slice(before).filter(c => c.method !== 'GET').every(c => !c.ifMatch)).toBe(true);
  });
});

describe('old gateway (no revision contract) → writes refused visibly (R2 #1)', () => {
  it('loads, then blocks every write in push mode', async () => {
    await connect({ ifMatch: false });
    await runConnectConfigLoad({ document: 'd1' });
    expect(getConnectFileStatus().writesBlocked).toMatch(/Update CONNECT/);
    await fetchInterfaces();
    const before = gw.calls.length;
    await expect(updateInterface('s7-1', { ipAddress: '10.0.0.9' })).rejects.toBeInstanceOf(ConnectConfigWriteRefusedError);
    expect(gw.calls.slice(before).some(c => c.method !== 'GET')).toBe(false);
  });
});

describe('connect.configLoad command (F10, commands-mcp R1/R2/R7)', () => {
  it('is destructive and answers UI and MCP identically', async () => {
    const desc = createConnectCommandDescriptors().find(d => d.id === CONNECT_CONFIG_LOAD_COMMAND)!;
    expect(commandClassOf(desc)).toBe('destructive');
    expect(desc.undoLabel).toBeUndefined(); // no history step (R3)

    const registry = new CommandRegistry();
    ensureConnectCommandsRegistered(registry);
    // Not connected: same refusal for both origins.
    const ui = await registry.execute(CONNECT_CONFIG_LOAD_COMMAND, { document: 'd1' }, { origin: 'ui', viewer: FAKE_VIEWER });
    const mcp = await registry.execute(CONNECT_CONFIG_LOAD_COMMAND, { document: 'd1' }, { origin: 'mcp', viewer: FAKE_VIEWER });
    expect(ui).toEqual(mcp);
    expect(ui.ok).toBe(false);

    await connect({ interfaces: [{ ...S7_LIVE, ipAddress: '10.0.0.1' } as ConnectInterface] });
    const c1 = await registry.execute(CONNECT_CONFIG_LOAD_COMMAND, { document: 'd1' }, { origin: 'ui', viewer: FAKE_VIEWER });
    const c2 = await registry.execute(CONNECT_CONFIG_LOAD_COMMAND, { document: 'd1' }, { origin: 'mcp', viewer: FAKE_VIEWER });
    expect(c1).toEqual(c2);
    expect(c1).toMatchObject({ ok: true, value: { conflict: true } });
    // MCP flat confirm form.
    const v = (c1 as { value: { fileRevision: string; gatewayRevision: string } }).value;
    const done = await registry.execute(CONNECT_CONFIG_LOAD_COMMAND,
      { document: 'd1', action: 'load', fileRevision: v.fileRevision, gatewayRevision: v.gatewayRevision }, { origin: 'mcp', viewer: FAKE_VIEWER });
    expect(done.ok && (done.value as { loaded: boolean }).loaded).toBe(true);
    // An action without confirm is refused by the rule, not run.
    const bad = await registry.execute(CONNECT_CONFIG_LOAD_COMMAND, { document: 'd1', action: 'load' }, { origin: 'mcp', viewer: FAKE_VIEWER });
    expect(bad).toMatchObject({ ok: false, kind: 'disabled' });
  });
});


describe('document lease handoff', () => {
  async function leased() {
    await connect({ documentLease: true });
    setConnectLeaseTransport(gw.leaseRequest);
    await syncConnectFileToContext({ projectId: 'proj-1', docId: 'd1', ref: REF });
    expect(getConnectLease().leaseId).toBeTruthy();
  }

  it('awaits teardown before activating an unbound model and hides the previous WEB set', async () => {
    await leased();
    gw.releaseDelayMs = 40;
    const switching = syncConnectFileToContext({ projectId: 'proj-1', docId: 'd2', ref: null });
    expect(connectModelValuesAllowed()).toBe(false);
    await switching;
    expect(gw.leaseEvents).toEqual(['activate:d1', 'release', 'stopped', 'activate:d2']);
    expect(connectModelValuesAllowed()).toBe(false);
    expect(connectLeaseReason()).toBe(NO_DOCUMENT_CONFIG);
    expect(gw.webDocument?.documentId).toBe('d1');
    expect(gw.calls.filter(c => c.method === 'PUT' && c.path === '/config').every(c => !!c.leaseId)).toBe(true);
  });

  it('awaits teardown before loading the next bound model', async () => {
    await leased();
    docs[1].connectRef = REF;
    await syncConnectFileToContext({ projectId: 'proj-1', docId: 'd2', ref: REF });
    expect(gw.leaseEvents).toEqual(['activate:d1', 'release', 'stopped', 'activate:d2']);
    expect(getLinkedConnectFile()?.docId).toBe('d2');
  });

  it('stops even when write-back fails and keeps Not saved visible', async () => {
    await leased();
    await updateInterface('s7-1', { enabled: false });
    backend.external(REF, { ...FILE, Name: 'changed elsewhere' });
    await syncConnectFileToContext({ projectId: 'proj-1', docId: 'd2', ref: null });
    expect(gw.leaseEvents).toContain('stopped');
    expect(getConnectFileStatus().state).toBe('not-saved');
    expect(connectModelValuesAllowed()).toBe(false);
  });

  it('retains the leaving save failure after B successfully links its own file', async () => {
    await leased();
    await updateInterface('s7-1', { enabled: false });
    backend.external(REF, { ...FILE, Name: 'changed elsewhere' });
    const refB = 'models/B.connect.json';
    backend.external(refB, { ...FILE, Interfaces: FILE.Interfaces.map(i => ({ ...i, Enabled: false })) });
    docs[1].connectRef = refB;
    await syncConnectFileToContext({ projectId: 'proj-1', docId: 'd2', ref: refB });
    expect(getLinkedConnectFile()?.docId).toBe('d2');
    expect(getConnectFileStatus().state).toBe('saved');
    expect(getConnectFileStatus().previousSaveError).toContain('Not saved');
    expect(getConnectFileStatus().previousSaveError).toContain(REF);
  });

  it('finishes an in-flight A mutation for write-back without applying its late answer to B', async () => {
    await leased();
    const original = vi.mocked(globalThis.fetch).getMockImplementation()!;
    let finish!: () => void;
    const delayed = new Promise<void>(resolve => { finish = resolve; });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const response = await original(input, init);
      if (String(input).endsWith('/config/ops')) await delayed;
      return response;
    });
    const mutation = updateInterface('s7-1', { enabled: false }).then(() => null, error => error as Error);
    await vi.waitFor(() => expect(gw.opsCalls()).toHaveLength(1));
    const switching = syncConnectFileToContext({ projectId: 'proj-1', docId: 'd2', ref: null });
    expect(connectModelValuesAllowed()).toBe(false);
    finish();
    expect((await mutation)?.message).toContain('changed');
    await switching;
    expect(fileJson().Interfaces[0].Enabled).toBe(false);
    expect(getLinkedConnectFile()).toBeNull();
    expect(getConnectLease().document?.documentId).toBe('d2');
    expect(connectModelValuesAllowed()).toBe(false);
  });

  it('does not activate B after a failed teardown', async () => {
    await leased();
    gw.teardownFailed = true;
    await syncConnectFileToContext({ projectId: 'proj-1', docId: 'd2', ref: null });
    expect(gw.leaseEvents).toEqual(['activate:d1', 'release']);
    expect(connectLeaseReason()).toBe(LEASE_STOP_FAILED);
    expect(connectModelValuesAllowed()).toBe(false);
    await expect(updateInterface('s7-1', { enabled: false })).rejects.toThrow(LEASE_STOP_FAILED);
  });

  it('refuses values and mutations while another session owns CONNECT', async () => {
    await connect({ documentLease: true });
    gw.heldByOther = true;
    setConnectLeaseTransport(gw.leaseRequest);
    await syncConnectFileToContext({ projectId: 'proj-1', docId: 'd2', ref: null });
    expect(connectLeaseReason()).toBe(LEASE_HELD_ELSEWHERE);
    expect(connectModelValuesAllowed()).toBe(false);
    const count = gw.calls.length;
    await expect(updateInterface('x', { enabled: true })).rejects.toThrow(LEASE_HELD_ELSEWHERE);
    expect(gw.calls.length).toBe(count);
  });

  it.each([true, false])('carries the lease on ops, legacy, rename, bridge, profile and signal writes (ops: %s)', async ops => {
    await connect({ documentLease: true, ops, interfaces: [S7_LIVE],
      mirrors: [{ id: 'mr-00000001', enabled: true, sourceInterfaceId: 's7-1', targetInterfaceId: 'mqtt-1', signalPattern: '*' }],
      mappings: [{ enabled: true, sourceSignal: 'Run', destSignal: 'BridgedRun' }] });
    setConnectLeaseTransport(gw.leaseRequest);
    await syncConnectFileToContext({ projectId: 'proj-1', docId: 'd2', ref: null });
    await vi.waitFor(() => {
      expect(getConnectBridges().mirrors).toHaveLength(1);
      expect(getConnectBridges().mappings).toHaveLength(1);
    });
    expect(getConnectLease().leaseId).toBeTruthy();
    await updateInterface('s7-1', { enabled: false });
    // Clear real rules: after the activation refresh, replacing [] with [] correctly sends nothing.
    // Keep these ops before the legacy gate write, which reloads only the interface revision.
    await putMirrors([]); await putMappings([]);
    expect(gw.mirrors).toEqual([]); expect(gw.mappings).toEqual([]);
    expect(await setAllowWebToPlc('s7-1', 'r', true)).toMatchObject({ kind: 'ok' });
    const preview = await renameSignal('Run', 'Run2', null, true);
    expect(preview).toMatchObject({ kind: 'ok', result: { status: 'preview' } });
    expect(await renameSignal('Run', 'Run2', preview.kind === 'ok' ? preview.result.renameRevision : null, false, 'lease-rename'))
      .toMatchObject({ kind: 'ok', result: { status: 'committed' } });
    await activateProfile('profile');
    await connectRestFetch(`${GW}/signals/Run`, { method: 'PUT', body: JSON.stringify({ value: true }) });
    const writes = gw.calls.filter(c => c.method !== 'GET' && (c.path.startsWith('/config') || c.path.startsWith('/signals')));
    expect(writes.length).toBeGreaterThanOrEqual(6);
    expect(writes.every(c => c.leaseId === getConnectLease().leaseId)).toBe(true);
    expect(writes).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'PUT', path: '/config/interfaces/s7-1/allow-web-to-plc' }),
      expect.objectContaining({ method: 'POST', path: '/config/signals/rename' }),
      expect.objectContaining({ method: 'POST', path: '/config/profiles/profile/activate' }),
      expect.objectContaining({ method: 'PUT', path: '/signals/Run' }),
    ]));
    if (ops) {
      expect(gw.opsCalls().flatMap(call => call.ops)).toEqual(expect.arrayContaining([
        expect.objectContaining({ op: 'interface.patch', interfaceId: 's7-1' }),
        expect.objectContaining({ op: 'mirror.remove', id: 'mr-00000001' }),
        expect.objectContaining({ op: 'mapping.remove', sourceSignal: 'Run', destSignal: 'BridgedRun' }),
      ]));
    } else {
      expect(writes).toEqual(expect.arrayContaining([
        expect.objectContaining({ method: 'PUT', path: '/config/interfaces/s7-1' }),
        expect.objectContaining({ method: 'PUT', path: '/config/mirrors' }),
        expect.objectContaining({ method: 'PUT', path: '/config/mappings' }),
      ]));
    }
  });

  it('requires a fresh activation after reconnect and discards the previous lease id', async () => {
    await leased();
    const previous = getConnectLease().leaseId;
    connectLeaseSocketClosed(gw.leaseRequest);
    expect(connectModelValuesAllowed()).toBe(false);
    expect(getConnectLease().leaseId).toBeNull();
    setConnectLeaseTransport(gw.leaseRequest);
    await transitionConnectDocument({ projectId: 'proj-1', documentId: 'd1' });
    expect(getConnectLease().leaseId).not.toBe(previous);
    expect(gw.leaseEvents.filter(e => e === 'activate:d1')).toHaveLength(2);
  });

  it('keeps the old CONNECT stream rule when the capability is absent', async () => {
    await connect();
    await syncConnectFileToContext({ projectId: 'proj-1', docId: 'd2', ref: null });
    expect(connectModelValuesAllowed()).toBe(true);
    expect(gw.leaseEvents).toEqual([]);
  });

  // nighttest 2026-11-08: opening a model with a project file while CONNECT holds ANOTHER model's
  // configuration showed "differs from the model's file"; "Load from file" silently destroyed the
  // other model's gateway-only configuration and "Keep gateway and save to file" would have copied
  // it into this model's file.
  it("another model's gateway-only configuration: load-only conflict naming that model, keep refused", async () => {
    await connect({ documentLease: true, interfaces: [{ ...S7_LIVE, ipAddress: '10.0.0.1' } as ConnectInterface],
      webDocument: { projectId: 'proj-1', documentId: 'd2' } });
    setConnectLeaseTransport(gw.leaseRequest);
    const c = await runConnectConfigLoad({ document: 'd1' });
    expect(c).toMatchObject({ conflict: true, document: 'd1', actions: ['load'],
      otherDocument: { projectId: 'proj-1', documentId: 'd2', name: 'd2' } });
    expect((c as { diffSummary: string }).diffSummary).toMatch(/replaces it.*only on this CONNECT gateway.*"d2"/);
    expect((c as { keepDisabledReason?: string }).keepDisabledReason).toMatch(/belongs to another model/);
    expect(gw.configPuts()).toHaveLength(0);
    const confirm = { fileRevision: (c as { fileRevision: string }).fileRevision, gatewayRevision: (c as { gatewayRevision: string }).gatewayRevision };
    await expect(runConnectConfigLoad({ document: 'd1', action: 'keep', confirm })).rejects.toThrow(/belongs to another model/);
    expect(backend.writes).toHaveLength(0);
    // An explicit load is still possible, with the replacement said up front.
    const done = await runConnectConfigLoad({ document: 'd1', action: 'load', confirm });
    expect(done).toMatchObject({ loaded: true, outcome: 'load' });
    expect(gw.interfaces[0].ipAddress).toBe('192.168.0.10');
  });

  it("another model's file-backed configuration is no conflict: this model's file loads", async () => {
    docs[1].connectRef = 'models/d2.connect.json';
    await connect({ documentLease: true, interfaces: [{ ...S7_LIVE, ipAddress: '10.0.0.1' } as ConnectInterface],
      webDocument: { projectId: 'proj-1', documentId: 'd2' } });
    setConnectLeaseTransport(gw.leaseRequest);
    const r = await runConnectConfigLoad({ document: 'd1' });
    expect(r).toMatchObject({ loaded: true, outcome: 'load' });
    expect(gw.interfaces[0].ipAddress).toBe('192.168.0.10');
    expect(getConnectFileStatus().conflict).toBeNull();
  });

  it("edits of another model's configuration are refused while this model holds the lease (write gate included)", async () => {
    // nighttest 2026-11-08: with model B open, connect.allowWrites switched the write-to-PLC gate of
    // model A's interface on CONNECT; A's file never learned of it.
    await connect({ documentLease: true, interfaces: [S7_LIVE], webDocument: { projectId: 'proj-1', documentId: 'd1' } });
    setConnectLeaseTransport(gw.leaseRequest);
    await syncConnectFileToContext({ projectId: 'proj-1', docId: 'd2', ref: null });
    expect(getConnectLease().document?.documentId).toBe('d2');
    const count = gw.calls.length;
    expect(await setAllowWebToPlc('s7-1', 'r', true)).toMatchObject({ kind: 'error', message: NO_DOCUMENT_CONFIG });
    await expect(updateInterface('s7-1', { enabled: false })).rejects.toThrow(NO_DOCUMENT_CONFIG);
    expect(gw.calls.length).toBe(count);
    expect(gw.interfaces[0].allowWebToPlc ?? false).toBe(false);
  });

  it("the model's own configuration that differs still offers keep (unchanged rule)", async () => {
    await connect({ documentLease: true, interfaces: [{ ...S7_LIVE, ipAddress: '10.0.0.1' } as ConnectInterface],
      webDocument: { projectId: 'proj-1', documentId: 'd1' } });
    setConnectLeaseTransport(gw.leaseRequest);
    const c = await runConnectConfigLoad({ document: 'd1' });
    expect(c).toMatchObject({ conflict: true, actions: ['load', 'keep'] });
    expect((c as { otherDocument?: unknown }).otherDocument).toBeUndefined();
  });

  it('allows an approved host set after an unbound document activates', async () => {
    await connect({ documentLease: true, interfaces: [S7_LIVE] });
    setConnectLeaseTransport(gw.leaseRequest);
    await syncConnectFileToContext({ projectId: 'proj-1', docId: 'd2', ref: null });
    expect(connectModelValuesAllowed()).toBe(true);
    expect(getConnectLease().webDocument).toBe(null);
  });
});
