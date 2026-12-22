// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * End to end, plan-2027 Phase 2/3: the REAL browser streamer posts to a REAL CONNECT process,
 * CONNECT stores the batch in its rolling diagnostics log, and the REAL export fetches
 * `/diag/bundle` and receives a ZIP whose `log.ndjson` holds the browser entry AND CONNECT's own
 * entries. A second case restarts CONNECT on the same data folder and proves the browser entry
 * is still in the bundle (the "survives refresh and restart" promise of the plan).
 *
 * Needs a built CONNECT: `RV_CONNECT_DLL=<path to Connect.dll>`, or the newest sibling build in
 * `../realvirtual-Connect~/src/Connect/bin{2,}/{Debug,Release}/<tfm>/`. Logs its path and build time.
 * Without one the suite is skipped with a note — it never pretends to have run. CONNECT runs unlicensed in
 * a temp folder on a free loopback port: `/diag/*` and `/health` are exempt from the license
 * barrier on purpose (diagnostics must work exactly when licensing does not).
 *
 * plan-2028 also exercises snapshot/file/consent/send. The fake portal is selected with CONNECT's
 * real `--diagnostics-portal-base-url` option. Successful uploads require HTTPS: set RV_DIAG_E2E_TLS_CERT and
 * RV_DIAG_E2E_TLS_KEY to a test certificate/key covering 127.0.0.1, trusted by the child CONNECT.
 * There is no production option exposing the uploader's internal allowLoopbackHttp test switch.
 * Without TLS fixtures only the successful portal-upload case is explicitly skipped; snapshot,
 * filtering, consent and save-after-failure checks still run. No trust store or TLS validation is changed.
 * All cases run without a licence file, registration or signing key (plan F21/F22).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DiagnosticsSnapshot } from '../src/core/diagnostics/rv-diagnostics-send';

const CONNECT_REPO = [
  resolve(__dirname, '../../connect/src/Connect'),
  resolve(__dirname, '../../realvirtual-Connect~/src/Connect'),
].find(candidate => existsSync(candidate)) ?? resolve(__dirname, '../../realvirtual-Connect~/src/Connect');
const TLS_CERT = process.env.RV_DIAG_E2E_TLS_CERT;
const TLS_KEY = process.env.RV_DIAG_E2E_TLS_KEY;
const CAN_UPLOAD = !!TLS_CERT && !!TLS_KEY;
const REPORT_EMAIL = 'diagnostics-e2e@example.invalid';

function findConnectDll(): string | null {
  const explicit = process.env.RV_CONNECT_DLL;
  if (explicit) return existsSync(explicit) ? explicit : null;
  const candidates: { path: string; mtimeMs: number }[] = [];
  for (const bin of ['bin2', 'bin']) {
    for (const config of ['Debug', 'Release']) {
      const dir = join(CONNECT_REPO, bin, config);
      if (!existsSync(dir)) continue;
      // Prefer net8.0 on equal mtimes: no WinForms tray (the -windows build also works headless).
      const tfms = readdirSync(dir).sort((a, b) => a.length - b.length);
      for (const tfm of tfms) {
        for (const name of ['realvirtual-Connect.dll', 'Connect.dll']) {
          const candidate = join(dir, tfm, name);
          if (existsSync(candidate)) candidates.push({ path: candidate, mtimeMs: statSync(candidate).mtimeMs });
        }
      }
    }
  }
  return candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)[0]?.path ?? null;
}

const dll = findConnectDll();
if (dll) console.info(`[diagnostics-connect-e2e] using CONNECT ${dll} (built ${statSync(dll).mtime.toISOString()})`);

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

interface RunningConnect { process: ChildProcess; base: string; output: string[] }

async function startConnect(root: string, port: number, portalBase: string): Promise<RunningConnect> {
  const output: string[] = [];
  // --license-dir pins the license store (and runtime identity) inside the temp root: neither an
  // inherited RV_CONNECT_LICENSE_DIR nor an installed default may point at the operator's real one.
  const child = spawn('dotnet', [dll!, '--license-dir', join(root, 'license'), '--diagnostics-portal-base-url', portalBase], {
    cwd: root,
    env: {
      ...process.env,
      // CONNECT picks its port from REALVIRTUAL_CONNECT_PORT (never the operator's 5100 here).
      // ASPNETCORE_URLS is deliberately unset: appsettings' "Urls" would outrank it.
      REALVIRTUAL_CONNECT_PORT: String(port),
      RV_CONNECT_BIND_ADDRESS: '127.0.0.1',
      ASPNETCORE_URLS: '',
      ASPNETCORE_ENVIRONMENT: 'Production',
      RV_CONNECT_NO_SINGLE_INSTANCE: '1',
      RV_CONNECT_CONFIG_DIR: join(root, 'config'),
      RV_CONNECT_DATA_DIR: join(root, 'machine-data'),
      RV_CONNECT_LICENSE_DIR: join(root, 'license'),
      DataPath: join(root, 'data'),
      Web__Mode: 'off',
      Diagnosis__Enabled: 'false',
      Diagnostics__CustomerProjectLink: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout?.on('data', chunk => output.push(String(chunk)));
  child.stderr?.on('data', chunk => output.push(String(chunk)));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`CONNECT exited (${child.exitCode}):\n${output.join('')}`);
    try {
      const health = await fetch(`${base}/health`);
      if (health.ok) return { process: child, base, output };
    } catch { /* not listening yet */ }
    await new Promise(r => setTimeout(r, 250));
  }
  child.kill();
  throw new Error(`CONNECT did not answer /health within 90 s:\n${output.join('')}`);
}

async function stopConnect(running: RunningConnect | null): Promise<void> {
  if (!running || running.process.exitCode !== null) return;
  const exited = new Promise<void>(r => running.process.once('exit', () => r()));
  running.process.kill();
  await Promise.race([exited, new Promise(r => setTimeout(r, 10_000))]);
  expect(running.output.join('')).not.toMatch(/licenseKeyHash/i);
}

interface Bundle { log: Array<Record<string, unknown>>; environment: Record<string, any> }

function unpackBundle(bytes: Uint8Array) {
  const files = unzipSync(bytes);
  // D16: sender proof must stay out of every bundle entry, including log.ndjson.
  for (const [name, data] of Object.entries(files)) expect(strFromU8(data), name).not.toMatch(/licenseKeyHash/i);
  return files;
}

function expectUserPreview(snapshot: DiagnosticsSnapshot, note: string, lines: string[] = []) {
  expect(snapshot.preview.join('\n')).not.toMatch(/licenseKeyHash/i);
  expect(snapshot.preview).toEqual([
    JSON.stringify({ note, senderKind: 'user', userConfirmation: null }),
    ...lines.slice(0, 200),
  ]);
}

function readBundle(bytes: Uint8Array): Bundle {
  const files = unpackBundle(bytes);
  expect(Object.keys(files)).toEqual(expect.arrayContaining(['log.ndjson', 'environment.json', 'README.txt']));
  const log = strFromU8(files['log.ndjson']).split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { log, environment: JSON.parse(strFromU8(files['environment.json'])) };
}

function installDownloadDocument(): void {
  // Install only after the diagnostics imports: their HMI dependencies probe the DOM on import.
  (globalThis as Record<string, unknown>).document = {
    createElement: () => ({ click() {}, remove() {} }),
    body: { appendChild() {} },
    getElementById: () => null,
  };
}

interface PortalCall {
  method: string; path: string; headers: IncomingMessage['headers']; body: Buffer;
}

async function startFakePortal() {
  const calls: PortalCall[] = [];
  const failures: string[] = [];
  const ticket = { ticketId: 'DX-20261112-ABCDEFGH', expiresAt: new Date(Date.now() + 90 * 86400_000).toISOString() };
  const difficulty = 8;
  let challengeNumber = 0;
  let challenge = '';
  let challengeUsed = false;
  let rejectChallenge = false;
  let uploadMetadata: { sizeBytes: number; sha256: string } | null = null;
  let base = '';
  const handle = (request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      calls.push({ method: request.method!, path: request.url!, headers: request.headers, body });
      response.setHeader('Content-Type', 'application/json');
      if (request.method === 'GET' && request.url === '/connect/diagnostics/challenge') {
        if (rejectChallenge) {
          response.statusCode = 429;
          response.setHeader('Retry-After', '60');
          response.end(JSON.stringify({ code: 'rate-limited' }));
          return;
        }
        challenge = `e2e-challenge-${++challengeNumber}`;
        challengeUsed = false;
        response.end(JSON.stringify({ challenge, difficulty, expiresAt: new Date(Date.now() + 300_000).toISOString() }));
      } else if (request.method === 'POST' && request.url === '/connect/diagnostics/init') {
        const metadata = JSON.parse(body.toString('utf8'));
        expect(metadata.email).toBe(REPORT_EMAIL);
        expect(metadata.licenseId ?? null).toBeNull();
        expect(metadata.challenge).toBe(challenge);
        expect(challengeUsed).toBe(false);
        expect(metadata.nonce).toMatch(/^\d+$/);
        const proof = createHash('sha256').update(`${challenge}:${metadata.snapshotHash}:${metadata.nonce}`).digest();
        expect(proof[0]).toBe(0); // Eight leading zero bits, the fake portal's difficulty.
        expect(metadata.sizeBytes).toBeLessThanOrEqual(5_242_880);
        expect(metadata.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(metadata.sha256).toBe(metadata.snapshotHash);
        expect(metadata).not.toHaveProperty('md5');
        expect(metadata).not.toHaveProperty('crc32c');
        uploadMetadata = { sizeBytes: metadata.sizeBytes, sha256: metadata.sha256 };
        challengeUsed = true;
        response.end(JSON.stringify({
          uploadId: 'e2e-upload', uploadUrl: `${base}/up/e2e-token`,
          uploadHeaders: { 'Content-Type': 'application/zip' },
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }));
      } else if (request.method === 'PUT' && request.url === '/up/e2e-token') {
        expect(uploadMetadata).not.toBeNull();
        expect(request.headers['content-length']).toBe(String(uploadMetadata!.sizeBytes));
        expect(body.byteLength).toBe(uploadMetadata!.sizeBytes);
        expect(request.headers['content-type']).toBe('application/zip');
        expect(request.headers.authorization).toBeUndefined();
        expect(request.headers['idempotency-key']).toBeUndefined();
        expect(Object.keys(request.headers).filter(name => name !== 'host' && name !== 'connection').sort())
          .toEqual(['content-length', 'content-type']);
        expect(createHash('sha256').update(body).digest('hex')).toBe(uploadMetadata!.sha256);
        response.statusCode = 201;
        response.end(JSON.stringify({ ok: true }));
      } else if (request.method === 'POST' && request.url === '/connect/diagnostics/complete') {
        response.end(JSON.stringify(ticket));
      } else {
        failures.push(`Unexpected ${request.method} ${request.url}`);
        response.statusCode = 404;
        response.end('{}');
      }
    })().catch(error => {
      failures.push(String(error));
      response.statusCode = 500;
      response.end('{}');
    });
  };
  const tls = TLS_CERT && TLS_KEY;
  const server = tls
    ? createHttpsServer({ cert: readFileSync(TLS_CERT!), key: readFileSync(TLS_KEY!) }, handle)
    : createHttpServer(handle);
  await new Promise<void>((resolveListening, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListening());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fake portal has no port');
  base = `${tls ? 'https' : 'http'}://127.0.0.1:${address.port}`;
  return {
    base, calls, failures, ticket,
    rejectChallenges: (reject: boolean) => { rejectChallenge = reject; },
    close: () => new Promise<void>((resolveClose, reject) => {
      server.close(error => error ? reject(error) : resolveClose());
      server.closeAllConnections();
    }),
  };
}

describe.skipIf(!dll)('diagnostics: browser streamer -> CONNECT log -> export bundle (real CONNECT)', () => {
  const root = mkdtempSync(join(tmpdir(), 'rv-diag-e2e-'));
  const marker = `e2e-marker-${Date.now()}`;
  let connect: RunningConnect | null = null;
  let port = 0;
  const originalFetch = globalThis.fetch;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  let captured: Blob | null = null;
  let portal: Awaited<ReturnType<typeof startFakePortal>>;

  const post = (path: string, body: unknown) => originalFetch(`${connect!.base}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });

  async function filteredSnapshot(note: string): Promise<{ snapshot: DiagnosticsSnapshot; bytes: Uint8Array }> {
    const { diagnosticsStreamer, resetDiagnosticsConnectOriginForTests } = await import('../src/core/diagnostics/rv-diagnostics-streamer');
    const { createDiagnosticsSnapshot, saveDiagnosticsSnapshot } = await import('../src/core/diagnostics/rv-diagnostics-send');
    installDownloadDocument();
    resetDiagnosticsConnectOriginForTests(true);
    await diagnosticsStreamer.start();
    const geometry = '0.125 1.25 2.375 3.5 4.625 5.75 6.875 7.0 8.125';
    const bearer = 'Bearer e2e-secret-ABCDEFGHIJKLMN';
    const jws = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJlMmUtc2VjcmV0In0.abcdefghijkLMNOPQRSTuvwxyz0123456789_-';
    const safeMarker = `${marker}-safe-warning`;
    try {
      for (const msg of [safeMarker, `mesh positions ${geometry}`, `authorization ${bearer}`, `token ${jws}`]) {
        diagnosticsStreamer.enqueue({ t: new Date().toISOString(), src: 'web', lvl: 'error', cat: 'window', msg, tab: 'send-e2e' });
      }
      const snapshot = await createDiagnosticsSnapshot(15, note, REPORT_EMAIL);
      expect(snapshot.browserEntriesMayBeMissing).toBe(false);
      captured = null;
      await saveDiagnosticsSnapshot(snapshot);
      expect(captured).not.toBeNull();
      const bytes = new Uint8Array(await (captured as Blob | null)!.arrayBuffer());
      expect(bytes.byteLength).toBe(snapshot.sizeBytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(snapshot.snapshotHash);
      const files = unpackBundle(bytes);
      const lines = strFromU8(files['log.ndjson']).split('\n').filter(Boolean);
      expectUserPreview(snapshot, note, lines);
      expect(strFromU8(files['note.txt'])).toBe(note);
      const allText = Object.values(files).map(file => strFromU8(file)).join('\n');
      expect(allText).not.toContain(REPORT_EMAIL);
      expect(allText).toContain(safeMarker);
      for (const forbidden of [geometry, bearer, 'e2e-secret-ABCDEFGHIJKLMN', jws]) expect(allText).not.toContain(forbidden);
      return { snapshot, bytes };
    } finally { diagnosticsStreamer.stop(); }
  }

  beforeAll(async () => {
    port = await freePort();
    portal = await startFakePortal();
    connect = await startConnect(root, port, portal.base);
    if (!CAN_UPLOAD) console.warn('[diagnostics-connect-e2e] successful fake-portal upload skipped: requires trusted RV_DIAG_E2E_TLS_CERT / RV_DIAG_E2E_TLS_KEY. Snapshot/consent/save-after-failure cases still run without a licence file.');
    const base = connect.base;
    // The viewer is served BY CONNECT, so it uses relative URLs. Here the page origin is played by
    // a fetch that resolves them against the gateway; the streamer singleton binds this fetch when
    // its module is first imported, which is why the modules are imported only after this line.
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      originalFetch(typeof input === 'string' && input.startsWith('/') ? `${base}${input}` : input, init)) as typeof fetch;
    // The export hands its ZIP to the browser as an object URL on an <a download>; capture the blob.
    URL.createObjectURL = ((blob: Blob) => { captured = blob; return 'blob:rv-diag-e2e'; }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;
  }, 120_000);

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    delete (globalThis as Record<string, unknown>).document;
    await stopConnect(connect);
    await portal?.close();
    try { rmSync(root, { recursive: true, force: true }); } catch { /* a log file may still be held briefly */ }
  }, 30_000);

  it('streams a browser error into CONNECT and exports a bundle with both sources', async () => {
    const streamerModule = await import('../src/core/diagnostics/rv-diagnostics-streamer');
    const { exportDiagnostics } = await import('../src/core/diagnostics/rv-diagnostics-export');
    const { diagnosticsStreamer, resetDiagnosticsConnectOriginForTests } = streamerModule;
    installDownloadDocument();
    resetDiagnosticsConnectOriginForTests(true);
    await diagnosticsStreamer.start();
    diagnosticsStreamer.enqueue({
      t: new Date().toISOString(), src: 'web', lvl: 'error', cat: 'window',
      msg: `${marker} password=hunter2`, stack: 'Error: boom\n    at e2e', tab: 'e2e-tab',
    });
    for (let i = 0; i < 10 && diagnosticsStreamer.getStatus().queued > 0; i++) await diagnosticsStreamer.flushAndWait();
    expect(diagnosticsStreamer.getStatus()).toMatchObject({
      active: true, disabledReason: null, rejectedBatches: 0, queued: 0,
    });

    const result = await exportDiagnostics({ minutes: 15 });
    expect(result).toMatchObject({ ok: true, source: 'connect' });
    expect(result.file).toMatch(/^rv-diagnostics-.*\.zip$/);
    expect(captured).not.toBeNull();
    const { log, environment } = readBundle(new Uint8Array(await captured!.arrayBuffer()));

    const web = log.filter(e => e.src === 'web' && String(e.msg).includes(marker));
    expect(web).toHaveLength(1);
    expect(String(web[0].msg)).not.toContain('hunter2');
    expect(log.some(e => e.src === 'connect')).toBe(true);
    const times = log.map(e => Date.parse(String(e.t)));
    expect([...times].sort((a, b) => a - b)).toEqual(times);

    expect(environment.windowMinutes).toBe(15);
    expect(environment.connect?.version).toBeTruthy();
    expect(Array.isArray(environment.web?.tabs)).toBe(true);
    expect(environment.web.tabs.length).toBeGreaterThanOrEqual(1);
    diagnosticsStreamer.stop();
  }, 60_000);

  it('keeps the browser entry across a CONNECT restart', async () => {
    await stopConnect(connect);
    connect = await startConnect(root, port, portal.base);
    const response = await originalFetch(`${connect.base}/diag/bundle?minutes=15`);
    expect(response.status).toBe(200);
    const { log } = readBundle(new Uint8Array(await response.arrayBuffer()));
    expect(log.some(e => e.src === 'web' && String(e.msg).includes(marker))).toBe(true);
  }, 120_000);

  it('returns an empty prefill without a licence and rejects missing, malformed or control-character e-mails', async () => {
    const prefill = await originalFetch(`${connect!.base}/diag/prefill`);
    const prefillText = await prefill.clone().text();
    expect({ status: prefill.status, prefillText }).toMatchObject({ status: 200 });
    expect(await prefill.json()).toEqual({ email: null, licenseId: null, customerProjectLink: null });
    for (const email of [undefined, '', 'invalid', 'a@b.c', 'a'.repeat(243) + '@example.com', 'user@example.com\r\n']) {
      const response = await post('/diag/snapshot', { minutes: 15, note: '', email });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'email-invalid' });
    }
    expect(portal.calls).toHaveLength(0);
  });

  it('freezes and saves a suggestion without logs, state, licence or machine details', async () => {
    const { createDiagnosticsSnapshot, saveDiagnosticsSnapshot, supportsDiagnosticsSuggest } = await import('../src/core/diagnostics/rv-diagnostics-send');
    installDownloadDocument();
    expect(await supportsDiagnosticsSuggest()).toBe(true);
    const privateModel = 'SuggestionPrivateModel';
    const ingested = await post('/diag/client-log', { entries: [
      { t: new Date().toISOString(), src: 'web', lvl: 'warn', tab: 'suggest-tab-one', cat: 'test', msg: `${marker}-excluded-warning` },
      ...['one', 'two'].map(tab => ({
        t: new Date().toISOString(), src: 'web', lvl: 'info', kind: 'state', tab: `suggest-tab-${tab}`,
        state: { webVersion: `1.2.3-${tab}`, modelName: privateModel, nodeCount: 123, signalCount: 456 },
      })),
    ] });
    expect(ingested.status).toBe(202);
    expect(await ingested.json()).toMatchObject({ accepted: 3 });
    const note = 'Please improve the status indicator.';
    const snapshot = await createDiagnosticsSnapshot(15, note, REPORT_EMAIL, 'excluded-license', undefined,
      { kind: 'suggestion', includeLog: false });
    expectUserPreview(snapshot, note);
    expect(snapshot.scope).toEqual({ tabs: 0, windowMinutes: 15, lines: 0, droppedLines: 0 });
    expect(snapshot.browserEntriesMayBeMissing).toBe(false);
    captured = null;
    await saveDiagnosticsSnapshot(snapshot);
    expect(captured).not.toBeNull();
    const bytes = new Uint8Array(await (captured as Blob | null)!.arrayBuffer());
    expect(bytes.byteLength).toBe(snapshot.sizeBytes);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(snapshot.snapshotHash);
    const files = unpackBundle(bytes);
    expect(Object.keys(files).sort()).toEqual(['README.txt', 'environment.json', 'log.ndjson', 'note.txt']);
    expect(files['log.ndjson'].byteLength).toBe(0);
    expect(strFromU8(files['note.txt'])).toBe(note);
    const environment = JSON.parse(strFromU8(files['environment.json']));
    expect(Object.keys(environment).sort()).toEqual(['connect', 'createdAt', 'kind', 'logIncluded', 'windowMinutes']);
    expect(environment).toMatchObject({ windowMinutes: 15, kind: 'suggestion', logIncluded: false });
    expect(Object.keys(environment.connect)).toEqual(['version']);
    expect(environment.connect.version).toBeTruthy();
    expect(strFromU8(files['README.txt'])).toContain('log.ndjson is empty');
    const allText = Object.values(files).map(file => strFromU8(file)).join('\n');
    for (const excluded of [privateModel, `${marker}-excluded-warning`, 'excluded-license', REPORT_EMAIL,
      'machineName', 'osDescription', 'processUptime', 'nodeCount', 'signalCount']) {
      expect(allText).not.toContain(excluded);
    }
    expect(portal.calls).toHaveLength(0);
  }, 60_000);

  it('keeps preview/file identity, filters browser payloads, rejects foreign/reused consent and saves after send failure', async () => {
    portal.rejectChallenges(true);
    const { snapshot, bytes } = await filteredSnapshot('Unlicensed support report');
    const foreignResponse = await post('/diag/snapshot', { minutes: 15, note: 'Different report', email: REPORT_EMAIL });
    expect(foreignResponse.status).toBe(200);
    const foreign = await foreignResponse.json() as DiagnosticsSnapshot;
    const consentResponse = await post(`/diag/snapshot/${snapshot.snapshotId}/consent`, { snapshotHash: snapshot.snapshotHash });
    expect(consentResponse.status).toBe(200);
    const { nonce } = await consentResponse.json() as { nonce: string };
    const foreignSend = await post('/diag/send', { snapshotId: foreign.snapshotId, nonce });
    expect(foreignSend.status).toBe(403);
    expect(await foreignSend.json()).toMatchObject({ error: 'consent-required' });
    expect(portal.calls).toHaveLength(0);
    const failed = await post('/diag/send', { snapshotId: snapshot.snapshotId, nonce });
    expect({ status: failed.status, text: await failed.clone().text() }).toMatchObject({ status: CAN_UPLOAD ? 429 : 502 });
    expect(await failed.json()).toMatchObject({ error: CAN_UPLOAD ? 'rate-limited' : 'portal-rejected' });
    const callCount = portal.calls.length;
    const reused = await post('/diag/send', { snapshotId: snapshot.snapshotId, nonce });
    expect(reused.status).toBe(403);
    expect(await reused.json()).toMatchObject({ error: 'consent-required' });
    const file = await originalFetch(`${connect!.base}/diag/snapshot/${snapshot.snapshotId}/file`);
    expect(file.status).toBe(200);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
    expect(portal.calls).toHaveLength(callCount);
    expect(portal.failures).toEqual([]);
    portal.rejectChallenges(false);
    portal.calls.length = 0;
  }, 60_000);

  it.skipIf(!CAN_UPLOAD)('uploads without a licence through consent -> challenge/proof/init/PUT/complete', async () => {
    expect(existsSync(join(root, 'license', '.license'))).toBe(false);
    const { snapshot, bytes } = await filteredSnapshot('Approved support report');
    const { sendDiagnosticsSnapshot } = await import('../src/core/diagnostics/rv-diagnostics-send');
    expect(portal.calls).toHaveLength(0);
    const expectedTicket = { ...portal.ticket, customerProjectLink: null };
    expect(await sendDiagnosticsSnapshot(snapshot)).toEqual(expectedTicket);
    expect(portal.failures).toEqual([]);
    expect(portal.calls.map(call => `${call.method} ${call.path}`)).toEqual([
      'GET /connect/diagnostics/challenge', 'POST /connect/diagnostics/init', 'PUT /up/e2e-token', 'POST /connect/diagnostics/complete',
    ]);
    const [challenge, init, upload, complete] = portal.calls;
    const metadata = JSON.parse(init.body.toString('utf8'));
    expect(metadata).toMatchObject({ snapshotHash: snapshot.snapshotHash, sizeBytes: bytes.byteLength, windowMinutes: 15, note: 'Approved support report', email: REPORT_EMAIL });
    expect(metadata.sha256).toBe(snapshot.snapshotHash);
    expect(metadata.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(metadata).not.toHaveProperty('md5');
    expect(metadata).not.toHaveProperty('crc32c');
    for (const call of [challenge, init, upload, complete]) expect(call.headers.authorization).toBeUndefined();
    expect(init.headers['idempotency-key']).toBe(snapshot.snapshotHash);
    expect(complete.headers['idempotency-key']).toBe(snapshot.snapshotHash);
    expect(new Uint8Array(upload.body)).toEqual(bytes);
    expect(upload.headers.authorization).toBeUndefined();
    expect(upload.headers['content-type']).toBe('application/zip');
    expect(upload.headers['content-length']).toBe(String(bytes.byteLength));
    expect(upload.headers['idempotency-key']).toBeUndefined();
    expect(Object.keys(upload.headers).filter(name => name !== 'host' && name !== 'connection').sort())
      .toEqual(['content-length', 'content-type']);
    expect(JSON.parse(complete.body.toString('utf8'))).toEqual({ uploadId: 'e2e-upload', snapshotHash: snapshot.snapshotHash });
    expect(Object.values(unzipSync(upload.body)).map(file => strFromU8(file)).join('\n')).not.toContain(REPORT_EMAIL);
    // Another explicit user action obtains a fresh nonce, but CONNECT reuses the ticket.
    expect(await sendDiagnosticsSnapshot(snapshot)).toEqual(expectedTicket);
    expect(portal.calls).toHaveLength(4);
  }, 120_000);
});

// An explicit RV_CONNECT_DLL that does not exist is an error, never a skip: the test runner pins it
// to its own CONNECT build, and a failed build must show up red instead of as a silent skip.
const explicitDllMissing = !dll && !!process.env.RV_CONNECT_DLL;
describe.runIf(explicitDllMissing)('diagnostics e2e (RV_CONNECT_DLL missing)', () => {
  it('RV_CONNECT_DLL points to an existing CONNECT build', () => {
    expect.fail(`RV_CONNECT_DLL=${process.env.RV_CONNECT_DLL} does not exist (did the CONNECT build fail?)`);
  });
});

describe.skipIf(!!dll || explicitDllMissing)('diagnostics e2e (skipped)', () => {
  it('needs a built CONNECT (set RV_CONNECT_DLL)', () => {
    console.warn('[diagnostics-connect-e2e] skipped: no built CONNECT found (set RV_CONNECT_DLL).');
  });
});
