// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { encryptGlb, parseEnvelopeHeader } from '../src/core/persistence/rv-crypto-utils';
import { SHARE_TERMS_VERSION } from '../src/core/share/rv-share-session';
import { ShareBackendStub, sha256Hex } from './helpers/rv-share-backend-stub';
import { shareGlbBytes } from './helpers/share-glb-fixture';

async function encrypted() {
  return encryptGlb(new Uint8Array(65), 'test password', new Uint8Array(32), { iterations: 1, chunkSize: 32 });
}
async function reserve(stub: ShareBackendStub, bytes: ArrayBuffer[], packageShape = bytes.length > 1) {
  const challenge = await (await stub.fetch(stub.apiBase + '/challenge')).json();
  const files = await Promise.all(bytes.map(async (data, index) => ({ sha256: await sha256Hex(data),
    size: data.byteLength, role: index ? 'asset' : 'main' })));
  const response = await stub.fetch(stub.apiBase + '/uploads', { method: 'POST', body: JSON.stringify({
    ...(packageShape ? { files, manifest: { version: 1, refs: [] } } : files[0]),
    filename: 'model.glb', email: 'uploader@example.test', altcha: btoa(JSON.stringify({ ...challenge, number: 3 })),
    terms: { demoNoWarranty: true, publicLink: true, rightsAndTerms: true,
      version: SHARE_TERMS_VERSION, acceptedAt: new Date().toISOString() },
  }) });
  expect(response.status).toBe(201);
  const upload = await response.json();
  const targets = upload.uploads ?? [upload];
  for (let i = 0; i < targets.length; i++) {
    expect((await stub.fetch(targets[i].uploadUrl, { method: 'PUT', headers: targets[i].uploadHeaders, body: bytes[i] })).status).toBe(200);
  }
  return { id: upload.id as string, confirm: () => stub.fetch(`${stub.apiBase}/uploads/${upload.id}/confirm`, {
    method: 'POST', headers: { 'Idempotency-Key': 'envelope-test' }, body: JSON.stringify(files[0]),
  }) };
}

describe('share backend stub v2.4 envelope contract', () => {
  it.each([false, true])('accepts RVE1 as a single file and replays confirm (package=%s)', async packageShape => {
    const stub = new ShareBackendStub({ altchaTestMode: true });
    const upload = await reserve(stub, [await encrypted()], packageShape);
    const first = await upload.confirm();
    expect(first.status).toBe(200);
    expect(await (await upload.confirm()).json()).toEqual(await first.json());
    expect(stub.confirmedCount()).toBe(1);
  });

  it.each(['magic', 'kdf', 'iterations', 'count', 'chunk-size', 'header', 'truncated'])
    ('rejects %s with 422 invalid-content', async mutation => {
      const stub = new ShareBackendStub({ altchaTestMode: true });
      let bytes = await encrypted();
      const header = await parseEnvelopeHeader(bytes), view = new DataView(bytes);
      if (mutation === 'magic') new Uint8Array(bytes)[0] = 0;
      if (mutation === 'kdf') new Uint8Array(bytes)[5] = 1;
      if (mutation === 'iterations') view.setUint32(6, 2_000_000, true);
      if (mutation === 'count') view.setUint32(header.headerLength - 4, header.chunkCount + 1, true);
      if (mutation === 'chunk-size') view.setUint32(header.headerLength - 8, 0, true);
      if (mutation === 'header') bytes = bytes.slice(0, header.headerLength - 1);
      if (mutation === 'truncated') bytes = bytes.slice(0, -34);
      const upload = await reserve(stub, [bytes]), response = await upload.confirm();
      expect(response.status).toBe(422);
      expect((await response.json()).error.code).toBe('invalid-content');
      expect(stub.confirmedCount()).toBe(0);
    });

  it.each([true, false])('rejects RVE1 in multi-file packages and retries (encrypted first=%s)', async first => {
    const stub = new ShareBackendStub({ altchaTestMode: true });
    const envelope = await encrypted(), glb = shareGlbBytes();
    const upload = await reserve(stub, first ? [envelope, glb] : [glb, envelope]);
    const response = await upload.confirm();
    expect(response.status).toBe(422);
    expect((await response.json()).error.code).toBe('invalid-content');
    expect((await upload.confirm()).status).toBe(409);
    expect(stub.confirmedCount()).toBe(0);
  });

  it.each(['envelope', 'glb'] as const)('orphan cleanup during confirm validation: 404, never published (%s)', async kind => {
    const stub = new ShareBackendStub({ altchaTestMode: true });
    const upload = await reserve(stub, [kind === 'envelope' ? await encrypted() : shareGlbBytes()]);
    expect(stub.stateOf(upload.id)).toBe('uploaded');
    // `confirm` runs synchronously up to the awaited content validation; the
    // sweep lands while it is suspended there (post-impl review A1).
    const pending = upload.confirm();
    expect(stub.runOrphanCleanup(Date.now() + 2 * 3600_000)).toEqual([upload.id]);
    const response = await pending;
    expect(response.status).toBe(404);
    expect((await response.json()).error.code).toBe('not-found');
    expect(stub.stateOf(upload.id)).toBe('absent');
    expect(stub.confirmedCount()).toBe(0);
    expect((await stub.fetch(`${stub.apiBase}/shares/${upload.id}/resolve`)).status).toBe(404);
  });

  it('continues accepting GLB magic', async () => {
    const stub = new ShareBackendStub({ altchaTestMode: true });
    expect((await (await reserve(stub, [shareGlbBytes()])).confirm()).status).toBe(200);
  });
});
