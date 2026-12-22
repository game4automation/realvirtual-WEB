// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { GatewayHealth } from '../hmi/connect-store';

export type DiagnosticsWindow = 5 | 15 | 30 | 60;
export type DiagnosticsKind = 'problem' | 'suggestion';

export interface DiagnosticsImage { name: string; mime: 'image/png' | 'image/jpeg' | 'image/webp'; dataBase64: string }
export type DiagnosticsImageReference = string | { savedPath: string }
  | { __rvImage: { data: string; mimeType: string } };
export interface DiagnosticsSnapshotOptions {
  kind?: DiagnosticsKind; includeLog?: boolean; images?: DiagnosticsImage[];
  senderKind?: 'user' | 'agent'; userConfirmation?: string;
}

export interface DiagnosticsSnapshot {
  snapshotId: string;
  snapshotHash: string;
  expiresAt: string;
  sizeBytes: number;
  scope: { tabs: number; windowMinutes: number; lines: number; droppedLines: number };
  preview: string[];
  /** Local scope information; never changes the immutable CONNECT report. */
  browserEntriesMayBeMissing?: boolean;
}

export interface DiagnosticsTicket { ticketId: string; expiresAt: string; customerProjectLink?: string | null }

export interface DiagnosticsPrefill { email: string | null; licenseId: string | null; customerProjectLink?: string | null }

export function diagnosticsProjectLink(value: unknown): string | null {
  try { return typeof value === 'string' && new URL(value).protocol === 'https:' ? value : null; }
  catch { return null; }
}

/** Decode every image before accepting it; canvas also removes embedded metadata. */
export async function prepareDiagnosticsImages(inputs: readonly (Blob | DiagnosticsImageReference)[]): Promise<DiagnosticsImage[]> {
  if (inputs.length > 5) throw new DiagnosticsSendError('images-invalid');
  return Promise.all(inputs.map(async (input, index) => {
    let blob: Blob;
    let name = `image-${index + 1}`;
    if (input instanceof Blob) { blob = input; if (input instanceof File) name = input.name; }
    else {
      const path = typeof input === 'string' ? input : 'savedPath' in input ? input.savedPath
        : `data:${input.__rvImage.mimeType};base64,${input.__rvImage.data}`;
      if (path.startsWith('data:image/')) {
        if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(path)) throw new DiagnosticsSendError('images-invalid');
        try {
          const binary = atob(path.split(',')[1]);
          blob = new Blob([Uint8Array.from(binary, char => char.charCodeAt(0))]);
        } catch { throw new DiagnosticsSendError('images-invalid'); }
      } else {
        if (!path || path.startsWith('/') || path.includes('\\') || path.includes(':') || path.split('/').some(part => !part || part === '..' || part === '.')) throw new DiagnosticsSendError('images-invalid');
        const { getProjectStore } = await import('../project/project-store');
        const backend = getProjectStore().getBackend();
        if (!backend) throw new DiagnosticsSendError('images-invalid');
        const document = await backend.readDocument(path);
        if (!document) throw new DiagnosticsSendError('images-invalid');
        blob = new Blob([new Uint8Array(document.bytes)]);
        name = path.split('/').at(-1)!;
      }
    }
    const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    const mime = bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71 ? 'image/png'
      : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? 'image/jpeg'
      : String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP' ? 'image/webp' : null;
    if (!mime) throw new DiagnosticsSendError('images-invalid');
    let bitmap: ImageBitmap;
    try { bitmap = await createImageBitmap(blob); } catch { throw new DiagnosticsSendError('images-invalid'); }
    try {
      const scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale)); canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext('2d');
      if (!context) throw new DiagnosticsSendError('images-invalid');
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const encode = (type: string, quality?: number) => new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new DiagnosticsSendError('images-invalid')), type, quality));
      let encoded = await encode(mime);
      if (encoded.size > 4 * 1024 * 1024) encoded = await encode('image/webp', 0.85);
      if (encoded.size > 4 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(encoded.type)) throw new DiagnosticsSendError('images-invalid');
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(new DiagnosticsSendError('images-invalid')); reader.readAsDataURL(encoded);
      });
      return { name: name.replace(/[\\/]/g, '_').slice(0, 80) || 'image', mime: encoded.type as DiagnosticsImage['mime'], dataBase64: dataUrl.split(',')[1] };
    } finally { bitmap.close(); }
  }));
}

export function isDiagnosticsEmailValid(email: string): boolean {
  const trimmed = email.trim();
  return trimmed.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed)
    && !Array.from(email).some(char => char.charCodeAt(0) < 32 || (char.charCodeAt(0) >= 127 && char.charCodeAt(0) <= 159));
}

export class DiagnosticsSendError extends Error {
  constructor(readonly code: string, readonly retryAfterSeconds?: number) {
    super(code);
    this.name = 'DiagnosticsSendError';
  }
}

export function diagnosticsSendErrorMessage(error: unknown): string {
  if (!(error instanceof DiagnosticsSendError)) return 'CONNECT could not be reached. Try Save file to keep a local copy.';
  switch (error.code) {
    case 'images-invalid': return 'Add up to 5 valid PNG, JPEG or WebP images, each at most 4 MB after resizing.';
    case 'confirmation-required': return "Sending needs the user's explicit yes.";
    case 'confirmation-invalid': return 'Quote the user’s explicit confirmation (3–500 characters).';
    case 'portal-update-pending': return 'The support portal does not accept images or agent reports yet. Use Save file instead.';
    case 'suggestions-unavailable': return 'Suggestions are not available yet on this server';
    case 'consent-required': return 'Your consent has expired. Review the preview and check the consent box again.';
    case 'snapshot-expired': return 'This preview has expired. Refresh the preview and give consent again.';
    case 'email-invalid': return 'Enter a valid e-mail address (up to 254 characters).';
    case 'rate-limited': {
      const seconds = error.retryAfterSeconds;
      return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
        ? `Support uploads are rate limited. Try again in ${Math.ceil(seconds)} seconds (after ${new Date(Date.now() + seconds * 1000).toLocaleTimeString()}). There is no automatic retry. You can use Save file.`
        : 'Support uploads are rate limited. Try again later or use Save file. There is no automatic retry.';
    }
    case 'portal-unreachable': return 'The support portal is not reachable right now. Use Save file to keep this report and try sending later.';
    case 'proof-invalid':
    case 'proof-expired':
    case 'proof-reused':
    case 'portal-rejected': return 'The support portal rejected the report. Use Save file and contact professional@realvirtual.io.';
    case 'snapshot-changed': return 'The snapshot no longer matches this preview. Refresh the preview and give consent again.';
    case 'request-timeout': return 'The diagnostics request timed out. Any existing preview is kept. You can try again manually or use Save file. There is no automatic retry.';
    default: return 'The diagnostics request failed. Try Save file to keep a local copy.';
  }
}

/** Race as well as abort: deadlines also bound response bodies and non-cooperative fetches. */
async function withDeadline<T>(timeoutMs: number, signal: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  const abort = () => {
    const reason = signal?.reason ?? new DOMException('Aborted', 'AbortError');
    rejectAbort(reason);
    controller.abort(reason);
  };
  signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => {
    const error = new DiagnosticsSendError('request-timeout');
    rejectAbort(error);
    controller.abort(error);
  }, timeoutMs);
  try { return await Promise.race([aborted, operation(controller.signal)]); }
  finally { clearTimeout(timeout); signal?.removeEventListener('abort', abort); }
}

async function request<T>(path: string, body: unknown, signal?: AbortSignal, timeoutMs = 20_000): Promise<T> {
  return withDeadline(timeoutMs, signal, async requestSignal => {
    const response = await fetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: requestSignal,
    });
    requestSignal.throwIfAborted();
    if (!response.ok) {
      const detail = await response.json().catch(() => ({})) as {
        error?: string; code?: string; detail?: string | { code?: string }; retryAfterSeconds?: number;
      };
      const portalCode = detail.code ?? (typeof detail.detail === 'string' ? detail.detail : detail.detail?.code);
      const code = portalCode && ['images-invalid', 'confirmation-required', 'confirmation-invalid', 'portal-update-pending', 'email-invalid', 'proof-invalid', 'proof-expired', 'proof-reused', 'rate-limited', 'suggestions-unavailable'].includes(portalCode)
        ? portalCode : detail.error ?? (response.status === 404 ? 'snapshot-expired'
        : response.status === 409 ? 'snapshot-changed' : response.status >= 500 ? 'portal-unreachable' : 'request-failed');
      throw new DiagnosticsSendError(code, detail.retryAfterSeconds);
    }
    return response.json() as Promise<T>;
  });
}

/** Same-origin only, just like /diag/bundle. Hosted viewers never probe localhost here. */
export async function supportsDiagnosticsSend(signal?: AbortSignal): Promise<boolean> {
  return supportsDiagnosticsCapability('diagSend', signal);
}

export async function supportsDiagnosticsSuggest(signal?: AbortSignal): Promise<boolean> {
  return supportsDiagnosticsCapability('diagSuggest', signal);
}

async function supportsDiagnosticsCapability(capability: 'diagSend' | 'diagSuggest', signal?: AbortSignal): Promise<boolean> {
  try { return await probeDiagnosticsCapability(capability, signal); } catch { return false; }
}

/** Throws when the probe itself fails (offline, timeout, HTTP error); resolves false only when /health answered without the capability. */
async function probeDiagnosticsCapability(capability: 'diagSend' | 'diagSuggest', signal?: AbortSignal): Promise<boolean> {
  return withDeadline(5000, signal, async requestSignal => {
    const response = await fetch('/health', { signal: requestSignal });
    requestSignal.throwIfAborted();
    if (!response.ok) throw new DiagnosticsSendError(response.status >= 500 ? 'portal-unreachable' : 'request-failed');
    const health = await response.json() as GatewayHealth;
    return (health.status === 'ok' || health.status === 'starting') && health.capabilities?.[capability] === true;
  });
}

/** Optional local hints only; a missing or older CONNECT leaves the fields empty. */
export async function prefillDiagnosticsContact(signal?: AbortSignal): Promise<DiagnosticsPrefill> {
  try {
    return await withDeadline(5000, signal, async requestSignal => {
      const response = await fetch('/diag/prefill', { signal: requestSignal });
      if (!response.ok) return { email: null, licenseId: null };
      const value = await response.json() as DiagnosticsPrefill;
      return {
        email: typeof value.email === 'string' && isDiagnosticsEmailValid(value.email) ? value.email.trim() : null,
        licenseId: typeof value.licenseId === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(value.licenseId) ? value.licenseId : null,
        customerProjectLink: diagnosticsProjectLink(value.customerProjectLink),
      };
    });
  } catch { return { email: null, licenseId: null }; }
}

export async function createDiagnosticsSnapshot(
  minutes: DiagnosticsWindow, note: string, email: string, licenseId?: string | null, signal?: AbortSignal,
  options?: DiagnosticsSnapshotOptions,
): Promise<DiagnosticsSnapshot> {
  if (!isDiagnosticsEmailValid(email)) throw new DiagnosticsSendError('email-invalid');
  // A failed probe (offline, timeout, HTTP error) is reported as that error; only an answering /health without the capability means 'suggestions-unavailable'.
  // A plain log-bearing problem needs nothing newer, so a failed probe changes nothing for it.
  const needsSuggest = options?.kind === 'suggestion' || options?.includeLog === false;
  const suggestSupported = options
    ? await probeDiagnosticsCapability('diagSuggest', signal).catch(error => { if (needsSuggest) throw error; return false; })
    : false;
  // Never fall back to a log-bearing problem when a newer request cannot be honoured.
  if (!suggestSupported && (options?.kind === 'suggestion' || options?.includeLog === false)) {
    signal?.throwIfAborted();
    throw new DiagnosticsSendError('suggestions-unavailable');
  }
  const includeLog = !suggestSupported || options?.includeLog !== false;
  let acknowledged = true;
  if (includeLog) {
    const { flushDiagnosticsStreamer, queueTabStateSnapshot } = await import('./rv-diagnostics-streamer');
    queueTabStateSnapshot();
    acknowledged = await flushDiagnosticsStreamer(5000, signal);
  }
  signal?.throwIfAborted();
  const snapshot = await request<DiagnosticsSnapshot>('/diag/snapshot', {
    minutes, note: note.slice(0, 2000), email: email.trim(), ...(includeLog && licenseId ? { licenseId } : {}),
    ...(suggestSupported ? { ...(options?.kind === 'suggestion' ? { kind: 'suggestion' } : {}), includeLog } : {}),
    ...(options?.images?.length ? { images: options.images } : {}),
    ...(options?.senderKind === 'agent' ? { senderKind: 'agent' } : {}),
    ...(options?.userConfirmation !== undefined ? { userConfirmation: options.userConfirmation } : {}),
  }, signal);
  return { ...snapshot, browserEntriesMayBeMissing: includeLog && !acknowledged };
}

/** Called after dialog consent or the report command's explicit confirmation check. */
export async function sendDiagnosticsSnapshot(
  snapshot: DiagnosticsSnapshot, signal?: AbortSignal, timeoutMs = 60_000,
): Promise<DiagnosticsTicket> {
  const consent = await request<{ nonce: string; expiresAt: string }>(
    `/diag/snapshot/${encodeURIComponent(snapshot.snapshotId)}/consent`, { snapshotHash: snapshot.snapshotHash }, signal, timeoutMs,
  );
  signal?.throwIfAborted();
  return request('/diag/send', { snapshotId: snapshot.snapshotId, nonce: consent.nonce }, signal, timeoutMs);
}

export async function saveDiagnosticsSnapshot(snapshot: DiagnosticsSnapshot, signal?: AbortSignal): Promise<void> {
  const blob = await withDeadline(20_000, signal, async requestSignal => {
    const response = await fetch(`/diag/snapshot/${encodeURIComponent(snapshot.snapshotId)}/file`, { signal: requestSignal });
    if (!response.ok) throw new DiagnosticsSendError(response.status === 404 ? 'snapshot-expired' : 'request-failed');
    return response.blob();
  });
  signal?.throwIfAborted();
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `rv-diagnostics-${snapshot.snapshotId}.zip`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally { URL.revokeObjectURL(url); }
}
