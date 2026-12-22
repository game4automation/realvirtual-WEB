// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { SHARE_TERMS_VERSION, isValidShareEmail } from '../../src/core/share/rv-share-session';
import { isEncryptedEnvelope, MAX_SHARE_KDF_ITERATIONS, parseEnvelopeHeader } from '../../src/core/persistence/rv-crypto-utils';

/** In-memory contract-v2 backend. Test mode only lowers PoW work; proof is still verified. */
export interface ShareBackendStubOptions {
  maxFileBytes?: number;
  limitsEnabled?: boolean;
  altchaTestMode?: boolean;
  uploadsEnabled?: boolean;
  downloadsEnabled?: boolean;
  dailyBytes?: number;
  dailyUploads?: number;
  reportLimit?: number;
  orphanGraceMs?: number;
  termsVersion?: string;
  now?: () => number;
}

type UploadState = 'created' | 'uploaded' | 'confirmed' | 'deleted' | 'blocked';
interface StubFile { sha256: string; size: number; role: 'main' | 'asset'; incoming?: ArrayBuffer }
interface UploadRecord {
  id: string;
  filename: string;
  email?: string;
  size: number;
  sha256: string;
  deleteKeyHash: string;
  allowDownload: boolean;
  meta: unknown;
  state: UploadState;
  createdAt: number;
  expiresAt: string;
  tier: 'demo';
  termsVersion: string;
  termsAcceptedAt: string;
  termsAt: string;
  incoming?: ArrayBuffer;
  published?: ArrayBuffer;
  files?: StubFile[];
  uploadExpiresAt: number;
  uploadSignature: string;
  idempotencyKey?: string;
  confirmBody?: unknown;
  goneReason?: 'expired' | 'deleted' | 'blocked';
}
export interface RecordedRequest {
  method: string;
  url: string;
  authorized: boolean;
  byteLength?: number;
  body?: string;
  headers: Record<string, string>;
}

export class ShareBackendStub {
  readonly apiBase = 'https://share.example.test/v2';
  readonly storageBase = 'https://storage.example.test';
  readonly requests: RecordedRequest[] = [];
  readonly reports: { id: string; reason: string; message?: string }[] = [];
  uploadsEnabled: boolean;
  downloadsEnabled: boolean;
  private uploads = new Map<string, UploadRecord>();
  private challenges = new Map<string, { challenge: string; salt: string; expiresAt: number; used: boolean }>();
  private downloadTokens = new Map<string, { id: string; expiresAt: number }>();
  private seq = 0;
  private day = '';
  private reservedBytes = 0;
  private reservedCount = 0;
  private reportsToday = 0;
  constructor(private readonly opts: ShareBackendStubOptions = {}) {
    this.uploadsEnabled = opts.uploadsEnabled ?? true;
    this.downloadsEnabled = opts.downloadsEnabled ?? true;
  }
  private now(): number { return this.opts.now?.() ?? Date.now(); }
  private get termsVersion(): string { return this.opts.termsVersion ?? SHARE_TERMS_VERSION; }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = normaliseHeaders(init?.headers);
    const body = init?.body;
    this.requests.push({ method, url, authorized: Boolean(headers.authorization), headers,
      byteLength: body instanceof Blob ? body.size : body instanceof ArrayBuffer ? body.byteLength : ArrayBuffer.isView(body) ? body.byteLength : undefined,
      ...(typeof body === 'string' ? { body } : {}),
    });
    if (url.startsWith(this.storageBase + '/')) return this.storage(url, method, headers, body);
    if (!url.startsWith(this.apiBase + '/')) return error(404, 'not-found');
    const today = new Date(this.now()).toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today; this.reservedBytes = 0; this.reservedCount = 0; this.reportsToday = 0;
    }
    const path = url.slice(this.apiBase.length).split('?')[0]!;
    const payload = parseJsonBody(body);
    if (path === '/limits' && method === 'GET') {
      if (this.opts.limitsEnabled === false) return error(404, 'not-found');
      return json(200, { maxFileBytes: this.opts.maxFileBytes ?? 700 * 1024 * 1024,
        expiryDays: 30, uploadsEnabled: this.uploadsEnabled, downloadsEnabled: this.downloadsEnabled,
        tier: 'demo', termsVersion: this.termsVersion });
    }
    if (path === '/challenge' && method === 'GET') return this.challenge();
    if (path === '/uploads' && method === 'POST') return this.createUpload(payload);
    const confirm = /^\/uploads\/([^/]+)\/confirm$/.exec(path);
    if (confirm && method === 'POST') return this.confirmUpload(decodeURIComponent(confirm[1]!), payload, headers);
    const resolve = /^\/shares\/([^/]+)\/resolve$/.exec(path);
    if (resolve && method === 'GET') return this.resolve(decodeURIComponent(resolve[1]!));
    const report = /^\/shares\/([^/]+)\/report$/.exec(path);
    if (report && method === 'POST') {
      if (this.reportsToday >= (this.opts.reportLimit ?? 10)) return error(429, 'rate-limited');
      const p = payload as { reason?: unknown; message?: unknown } | null;
      if (typeof p?.reason !== 'string' || !p.reason.trim() || p.reason.length > 100
        || (p.message !== undefined && (typeof p.message !== 'string' || p.message.length > 2000))) return error(400, 'bad-request');
      if (!this.uploads.has(decodeURIComponent(report[1]!))) return error(404, 'not-found');
      this.reportsToday++;
      this.reports.push({ id: decodeURIComponent(report[1]!), reason: p.reason,
        ...(typeof p.message === 'string' ? { message: p.message } : {}) });
      return json(202, {});
    }
    const share = /^\/shares\/([^/]+)$/.exec(path);
    if (share && method === 'DELETE') {
      const rec = this.uploads.get(decodeURIComponent(share[1]!));
      const key = headers['x-rv-delete-key'];
      if (!rec || !key || await hashText(key) !== rec.deleteKeyHash) return error(403, 'forbidden');
      this.retire(rec, 'deleted');
      return new Response(null, { status: 204 });
    }
    return error(404, 'not-found');
  };

  private async challenge(): Promise<Response> {
    const signature = crypto.randomUUID();
    const salt = `stub-${++this.seq}?expires=${Math.floor((this.now() + 300_000) / 1000)}&`;
    const number = this.opts.altchaTestMode ? 3 : 50;
    const challenge = await hashText(salt + number);
    this.challenges.set(signature, { salt, challenge, expiresAt: this.now() + 300_000, used: false });
    return json(200, { algorithm: 'SHA-256', challenge, salt, signature, maxnumber: this.opts.altchaTestMode ? 10 : 100 });
  }
  private async verifyAltcha(raw: unknown): Promise<boolean> {
    try {
      if (typeof raw !== 'string') return false;
      const proof = JSON.parse(atob(raw));
      const record = this.challenges.get(proof.signature);
      if (!record || record.used || record.expiresAt <= this.now() || proof.algorithm !== 'SHA-256'
        || record.salt !== proof.salt || record.challenge !== proof.challenge
        || !Number.isSafeInteger(proof.number) || proof.number < 0
        || await hashText(proof.salt + proof.number) !== record.challenge) return false;
      // Recheck after async crypto: simultaneous reuse has only one winner.
      if (record.used) return false;
      record.used = true;
      return true;
    } catch { return false; }
  }
  private async createUpload(payload: unknown): Promise<Response> {
    if (!this.uploadsEnabled) return error(503, 'uploads-disabled');
    const p = payload as { filename?: string; email?: string; size?: number; sha256?: string; allowDownload?: boolean;
      files?: StubFile[]; manifest?: { version: number; refs: { container: string; target: string; key: string }[] };
      meta?: unknown; altcha?: string; terms?: { demoNoWarranty?: boolean; publicLink?: boolean;
        rightsAndTerms?: boolean; version?: string; acceptedAt?: string } } | null;
    if (typeof p?.email !== 'string' || !isValidShareEmail(p.email)) return error(400, 'email-required');
    if (p?.terms?.demoNoWarranty !== true || p.terms.publicLink !== true || p.terms.rightsAndTerms !== true
      || p.terms.version !== this.termsVersion) return error(400, 'terms-required');
    const acceptedAt = p.terms.acceptedAt;
    if (typeof acceptedAt !== 'string'
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(acceptedAt)
      || !Number.isFinite(Date.parse(acceptedAt)) || Date.parse(acceptedAt) > this.now()
      || this.now() - Date.parse(acceptedAt) > 400 * 86_400_000) return error(400, 'terms-required');
    let files: StubFile[] | undefined;
    if (Object.hasOwn(p, 'files')) {
      if (!Array.isArray(p.files) || !p.files.length || p.files.length > 64
        || p.files.some(file => !file || !Number.isSafeInteger(file.size) || file.size <= 0
          || !/^[a-f0-9]{64}$/.test(file.sha256) || !['main', 'asset'].includes(file.role))
        || p.files.filter(file => file.role === 'main').length !== 1
        || new Set(p.files.map(file => file.sha256)).size !== p.files.length) return error(400, 'bad-request');
      files = p.files.map(({ sha256, size, role }) => ({ sha256, size, role }));
      const hashes = new Set(files.map(file => file.sha256)), manifest = p.manifest;
      if ((files.length > 1 && !manifest) || (manifest && (manifest.version !== 1 || !Array.isArray(manifest.refs)
        || manifest.refs.length > 4096 || manifest.refs.some(ref => !ref || !hashes.has(ref.container)
          || !hashes.has(ref.target) || typeof ref.key !== 'string' || ref.key.length > 512)))) return error(400, 'bad-request');
      const main = files.find(file => file.role === 'main')!;
      p.size = main.size; p.sha256 = main.sha256;
    }
    if (!Number.isSafeInteger(p.size) || p.size! <= 0 || !/^[a-f0-9]{64}$/.test(p.sha256 ?? '')) return error(400, 'bad-request');
    const totalSize = files?.reduce((sum, file) => sum + file.size, 0) ?? p.size!;
    if (!Number.isSafeInteger(totalSize) || totalSize > (this.opts.maxFileBytes ?? 700 * 1024 * 1024)) return error(413, 'too-large', 'The file is larger than the upload limit.');
    if (!await this.verifyAltcha(p.altcha)) return error(400, 'invalid-altcha');
    const deleteKey = crypto.randomUUID() + crypto.randomUUID();
    const deleteKeyHash = await hashText(deleteKey);
    if (!this.uploadsEnabled) return error(503, 'uploads-disabled');
    // No await between the quota check and reservation.
    if (this.reservedBytes + totalSize > (this.opts.dailyBytes ?? 1024 * 1024 * 1024)
      || this.reservedCount >= (this.opts.dailyUploads ?? 1000)) return error(429, 'rate-limited');
    this.reservedBytes += totalSize; this.reservedCount++;
    const id = `sh${++this.seq}`;
    const uploadExpiresAt = this.now() + 900_000;
    const uploadSignature = crypto.randomUUID();
    this.uploads.set(id, { id, filename: p.filename ?? 'model.glb', size: p.size!, sha256: p.sha256!,
      deleteKeyHash, email: p.email.trim(), meta: p.meta, allowDownload: false, state: 'created',
      createdAt: this.now(), expiresAt: new Date(this.now() + 30 * 86_400_000).toISOString(),
      tier: 'demo', termsVersion: p.terms.version!, termsAcceptedAt: acceptedAt,
      termsAt: new Date(this.now()).toISOString(), uploadExpiresAt, uploadSignature, files });
    return json(201, { id, deleteKey, uploadUrl: `${this.storageBase}/incoming/${id}?sig=${uploadSignature}`,
      uploadMethod: 'PUT', uploadExpiresAt: new Date(uploadExpiresAt).toISOString(),
      uploadHeaders: { 'Content-Type': 'model/gltf-binary', 'Content-Length': String(p.size),
        'x-amz-checksum-sha256': hexBase64(p.sha256!) },
      ...(files ? { uploads: files.map(file => ({ sha256: file.sha256,
        uploadUrl: `${this.storageBase}/incoming/${id}/${file.sha256}?sig=${uploadSignature}`,
        uploadMethod: 'PUT', uploadExpiresAt: new Date(uploadExpiresAt).toISOString(),
        uploadHeaders: { 'Content-Type': 'model/gltf-binary', 'Content-Length': String(file.size),
          'x-amz-checksum-sha256': hexBase64(file.sha256) } })) } : {}) });
  }
  private async confirmUpload(id: string, payload: unknown, headers: Record<string, string>): Promise<Response> {
    if (!this.uploadsEnabled) return error(503, 'uploads-disabled');
    const rec = this.uploads.get(id);
    if (!rec) return error(404, 'not-found');
    const p = payload as { sha256?: string; size?: number } | null;
    if (!headers['idempotency-key']) return error(400, 'bad-request');
    if (p?.sha256 !== rec.sha256 || p.size !== rec.size) return error(422, 'hash-mismatch');
    if (rec.state === 'confirmed') return headers['idempotency-key'] === rec.idempotencyKey
      ? json(200, rec.confirmBody) : error(409, 'conflict');
    if (rec.state === 'deleted' || rec.state === 'blocked') return error(409, 'conflict');
    const files = (rec.files ?? [{ sha256: rec.sha256, size: rec.size, role: 'main' as const, incoming: rec.incoming }])
      .map(file => ({ ...file }));
    if (files.some(file => !file.incoming)) return error(409, 'not-uploaded');
    for (const file of files) {
      if (!await validShareContent(file.incoming!, this.opts.maxFileBytes ?? 700 * 1024 * 1024)
        || (files.length > 1 && isEncryptedEnvelope(file.incoming!))) {
        this.retire(rec, 'deleted');
        return error(422, 'invalid-content');
      }
    }
    // Crypto parsing yields: recheck the state before making bytes public.
    // The orphan cleanup may have swept the record meanwhile (post-impl review
    // A1) — then it is a missing upload, never a 200 that `resolve` answers 404.
    if (this.uploads.get(id) !== rec) return error(404, 'not-found');
    if (rec.goneReason) return error(409, 'conflict');
    if (this.stateOf(id) === 'confirmed') return headers['idempotency-key'] === rec.idempotencyKey
      ? json(200, rec.confirmBody) : error(409, 'conflict');
    rec.published = files.find(file => file.role === 'main')!.incoming!.slice(0); rec.incoming = undefined;
    for (const file of rec.files ?? []) file.incoming = undefined;
    rec.state = 'confirmed'; rec.idempotencyKey = headers['idempotency-key'];
    rec.confirmBody = { id, url: `https://web.realvirtual.io/demo/?glb=s:${id}`, expiresAt: rec.expiresAt };
    return json(200, rec.confirmBody);
  }
  private resolve(id: string): Response {
    if (!this.downloadsEnabled) return error(503, 'downloads-disabled');
    const rec = this.uploads.get(id);
    if (rec?.state === 'confirmed' && Date.parse(rec.expiresAt) <= this.now()) this.retire(rec, 'expired');
    if (rec?.goneReason) return json(410, { error: { code: 'gone' }, reason: rec.goneReason });
    if (!rec || rec.state !== 'confirmed') return error(404, 'not-found');
    const token = crypto.randomUUID();
    const expiresAt = this.now() + 600_000;
    this.downloadTokens.set(token, { id, expiresAt });
    return json(200, { id, url: `${this.storageBase}/pub/${id}/model.glb?token=${token}`,
      tokenExpiresAt: new Date(expiresAt).toISOString(), shareExpiresAt: rec.expiresAt,
      allowDownload: false, tier: rec.tier, meta: rec.meta });
  }
  private async storage(url: string, method: string, headers: Record<string, string>, body: BodyInit | null | undefined): Promise<Response> {
    const parsed = new URL(url);
    const incoming = /^\/incoming\/([^/]+)(?:\/([a-f0-9]{64}))?$/.exec(parsed.pathname);
    if (method === 'PUT' && incoming) {
      const rec = this.uploads.get(incoming[1]!);
      if (!rec || parsed.searchParams.get('sig') !== rec.uploadSignature || rec.uploadExpiresAt <= this.now()) return error(403, 'forbidden');
      const file = rec.files?.find(candidate => candidate.sha256 === (incoming[2] ?? rec.sha256)) ?? (rec.files ? undefined : rec);
      if (!file || (incoming[2] && incoming[2] !== file.sha256)) return error(403, 'forbidden');
      if (headers['content-type'] !== 'model/gltf-binary' || headers['content-length'] !== String(file.size)
        || headers['x-amz-checksum-sha256'] !== hexBase64(file.sha256)) return error(403, 'forbidden');
      const bytes = body instanceof Blob ? await body.arrayBuffer() : toArrayBuffer(body);
      if (bytes.byteLength !== file.size) return error(403, 'forbidden');
      if (await sha256Hex(bytes) !== file.sha256) return error(422, 'hash-mismatch');
      file.incoming = bytes.slice(0);
      if (rec.state === 'created') rec.state = 'uploaded';
      return new Response(null, { status: 200 });
    }
    const published = /^\/pub\/([^/]+)\/model.glb$/.exec(parsed.pathname);
    if (method === 'GET' && published) {
      if (!this.downloadsEnabled) return error(503, 'downloads-disabled');
      const signed = this.downloadTokens.get(parsed.searchParams.get('token') ?? '');
      if (!signed || signed.id !== published[1] || signed.expiresAt <= this.now()) return error(403, 'forbidden');
      const rec = this.uploads.get(published[1]!);
      if (rec && Date.parse(rec.expiresAt) <= this.now()) this.retire(rec, 'expired');
      if (!rec?.published) return error(404, 'not-found');
      return new Response(rec.published.slice(0), { headers: { 'Content-Type': 'model/gltf-binary' } });
    }
    return error(404, 'not-found');
  }
  private retire(rec: UploadRecord, reason: 'deleted' | 'expired' | 'blocked'): void {
    rec.state = reason === 'blocked' ? 'blocked' : 'deleted'; rec.goneReason = reason;
    rec.incoming = undefined; rec.published = undefined; rec.email = undefined;
    for (const file of rec.files ?? []) file.incoming = undefined;
  }
  blockShare(id: string): void { const rec = this.uploads.get(id); if (rec) this.retire(rec, 'blocked'); }
  expireShare(id: string): void { const rec = this.uploads.get(id); if (rec) this.retire(rec, 'expired'); }
  lastCreatedId(): string | undefined { return [...this.uploads.keys()].at(-1); }
  stateOf(id: string): UploadState | 'absent' { return this.uploads.get(id)?.state ?? 'absent'; }
  termsOf(id: string): { version: string; acceptedAt: string; termsAt: string } | undefined {
    const rec = this.uploads.get(id); return rec
      ? { version: rec.termsVersion, acceptedAt: rec.termsAcceptedAt, termsAt: rec.termsAt } : undefined;
  }
  emailOf(id: string): string | undefined { return this.uploads.get(id)?.email; }
  deleteKeyHashOf(id: string): string | undefined { return this.uploads.get(id)?.deleteKeyHash; }
  confirmedCount(): number { return [...this.uploads.values()].filter(rec => rec.state === 'confirmed').length; }
  binaryRequests(): RecordedRequest[] { return this.requests.filter(req => req.byteLength !== undefined); }
  runOrphanCleanup(nowMs = this.now()): string[] {
    const swept: string[] = [];
    for (const [id, rec] of this.uploads) {
      if (rec.state === 'confirmed' && Date.parse(rec.expiresAt) <= nowMs) this.retire(rec, 'expired');
      if (nowMs - rec.createdAt >= (this.opts.orphanGraceMs ?? 3600_000)) {
        rec.incoming = undefined;
        for (const file of rec.files ?? []) file.incoming = undefined;
        if (rec.state === 'created' || rec.state === 'uploaded') { this.uploads.delete(id); swept.push(id); }
      }
    }
    return swept;
  }
}
async function validShareContent(data: ArrayBuffer, maxFileBytes: number): Promise<boolean> {
  const bytes = new Uint8Array(data);
  if (bytes.length > maxFileBytes || bytes.length < 4) return false;
  if (!isEncryptedEnvelope(bytes)) return new DataView(data).getUint32(0, true) === 0x46546c67;
  try {
    const header = await parseEnvelopeHeader(bytes);
    if (header.iterations > MAX_SHARE_KDF_ITERATIONS || (header.flags !== 0 && header.flags !== 1)) return false;
    const plainBytes = data.byteLength - header.headerLength - header.chunkCount * (1 + 12 + 4 + 16);
    if (plainBytes < 0) return false;
    return header.flags === 0 ? header.chunkSize === 0 && header.chunkCount === 1
      : header.chunkSize > 0 && header.chunkSize <= 0xffffffff - 16
        && Math.max(1, Math.ceil(plainBytes / header.chunkSize)) === header.chunkCount;
  } catch { return false; }
}
function error(status: number, code: string, message = code): Response {
  return json(status, { error: { code, message } });
}
function hexBase64(hex: string): string {
  return btoa(String.fromCharCode(...hex.match(/../g)!.map(byte => parseInt(byte, 16))));
}
async function hashText(value: string): Promise<string> { return sha256Hex(new TextEncoder().encode(value).buffer as ArrayBuffer); }

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body ?? {}), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function normaliseHeaders(init: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!init) return out;
  if (init instanceof Headers) {
    init.forEach((v, k) => { out[k.toLowerCase()] = v; });
  } else if (Array.isArray(init)) {
    for (const [k, v] of init) out[String(k).toLowerCase()] = String(v);
  } else {
    for (const [k, v] of Object.entries(init)) out[k.toLowerCase()] = String(v);
  }
  return out;
}

function parseJsonBody(body: BodyInit | null | undefined): unknown {
  if (typeof body !== 'string') return null;
  try { return JSON.parse(body); } catch { return null; }
}

function toArrayBuffer(body: BodyInit | null | undefined): ArrayBuffer {
  if (body instanceof ArrayBuffer) return body;
  if (ArrayBuffer.isView(body)) {
    return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
  }
  if (typeof body === 'string') return new TextEncoder().encode(body).buffer as ArrayBuffer;
  return new ArrayBuffer(0);
}

export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}
