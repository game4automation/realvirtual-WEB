// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { assertDocumentIntegrationTrust, assertIntegrationTrust, type IntegrationTrustHost } from '../src/core/engine/rv-reference-integrate-trust';
import { byteOriginOf, carryByteOrigin } from '../src/core/engine/rv-script-trust';
import { isIntegrationBase, recordIntegrationBase } from '../src/core/engine/rv-integration-base-origin';
import { IntegrationRefusal, INTEGRATION_REFUSALS } from '../src/core/engine/rv-reference-integrate-refusals';
import { SceneBaseStore, type BaseStoreIo } from '../src/core/hmi/scene/scene-base-store';
import { SceneBaseSwitch } from '../src/core/hmi/scene/scene-base-switch';
import { reprojectFromBaseBytes } from '../src/core/hmi/scene/scene-store-base-lifecycle';
import { setVariantInScene } from '../src/core/hmi/rv-run-lease';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { setAssetOverrides, setAssetReference } from '../src/core/engine/rv-asset-reference';
import type { SignatureState } from '../src/core/persistence/rv-sig-verify';
import { getProjectStore } from '../src/core/project/project-store';
import { RvDocument } from '../src/core/ops/rv-document';

const backend = { writable: true };
afterEach(() => { backend.writable = true; setVariantInScene(false); vi.restoreAllMocks(); });

function fixture(asset: SignatureState = 'none', document: SignatureState = 'none', chain?: SignatureState) {
  const source = new Group(); source.name = 'Part'; setNodeId(source, 'r');
  const visible = new Group(); visible.name = 'Placement'; setNodeId(visible, 'p');
  carryByteOrigin(visible, { originClass: 'local-input', sourceUrl: null });
  const instance = { baked: { signatureState: asset, template: source }, chainState: chain };
  const host = { placements: { instanceOf: () => instance, isPlacementRegistered: () => true, state: 'idle' },
    getSignatureState: () => document, allowUntrustedLogic: false, scriptsAllowedFor: vi.fn(() => true),
  } as unknown as IntegrationTrustHost;
  return { source, visible, host, instance };
}

describe('A2 reads the placement loader state', () => {
  it.each([
    ['online signed', 'valid', 'none', undefined, undefined],
    ['online unsigned', 'none', 'none', undefined, undefined],
    ['local library', 'none', 'none', undefined, undefined],
    ['own project', 'none', 'none', undefined, undefined],
    ['unsigned in signed document', 'none', 'valid', undefined, 'integration-logic-gated'],
    ['broken part', 'invalid', 'none', undefined, 'integration-logic-gated'],
    ['unverifiable part', 'unverifiable', 'none', undefined, 'integration-logic-gated'],
    ['signed inner in broken outer', 'valid', 'none', 'invalid', 'integration-logic-gated'],
  ] as const)('%s', (name, own, document, chain, code) => {
    const f = fixture(own, document, chain);
    const diagnostic = JSON.stringify({ name, own, document, chain, code });
    const run = () => assertIntegrationTrust(f.host, f.source, f.visible);
    if (code) expect(run, diagnostic).toThrow(expect.objectContaining({ code }));
    else expect(run, diagnostic).not.toThrow();
  });

  it('keeps a lower signature refused even after the execution gate was released', () => {
    const f = fixture('none', 'valid'); f.host.allowUntrustedLogic = true;
    expect(() => assertIntegrationTrust(f.host, f.source, f.visible), 'released unsigned part in signed document')
      .toThrow(expect.objectContaining({ code: 'integration-trust-lower' }));
  });

  it('fails closed for a disabled unrelated part when the document signature would disappear', () => {
    const f = fixture('none', 'valid'); const root = new Group();
    setAssetReference(f.visible, { assetId: 'disabled-unsigned', enabled: false }); root.add(f.visible);
    vi.spyOn(f.host.placements, 'instanceOf').mockReturnValue(null);
    expect(() => assertDocumentIntegrationTrust(f.host, root), 'disabled source without an instance cannot lose a signed document boundary')
      .toThrow(expect.objectContaining({ code: 'integration-disabled-trust-unknown', message: expect.stringContaining('Remove the placement') }));
  });

  it('checks retained nested scripts and unrelated placements before their trust boundary disappears', () => {
    const f = fixture(); const child = new Group(); child.name = 'RetainedChild'; setAssetReference(child, { assetId: 'child' });
    child.userData.realvirtual.WebComponent = {}; f.visible.add(child);
    f.host.scriptsAllowedFor = () => false;
    expect(() => assertIntegrationTrust(f.host, f.source, f.visible), 'retained nested script gate')
      .toThrow(expect.objectContaining({ code: 'integration-logic-gated' }));
    const signed = fixture('none', 'valid'); const document = new Group();
    setAssetReference(signed.visible, { assetId: 'unrelated-unsigned' }); document.add(signed.visible);
    expect(() => assertDocumentIntegrationTrust(signed.host, document), 'unsigned unrelated placement would gain execution after signature loss')
      .toThrow(expect.objectContaining({ code: 'integration-logic-gated' }));
  });

  it('asks the actual script permission, succeeds after local release, and refuses approved foreign provenance', () => {
    const f = fixture();
    f.source.userData.realvirtual.WebComponent = {}; f.visible.userData.realvirtual.WebComponent = {};
    const permission = vi.fn(() => false); f.host.scriptsAllowedFor = permission;
    expect(() => assertIntegrationTrust(f.host, f.source, f.visible), 'local script before release')
      .toThrow(expect.objectContaining({ code: 'integration-logic-gated' }));
    permission.mockReturnValue(true);
    expect(() => assertIntegrationTrust(f.host, f.source, f.visible), 'same script after release').not.toThrow();
    expect(permission.mock.calls.length, `permission reads=${permission.mock.calls.length}`).toBe(2);
    carryByteOrigin(f.visible, { originClass: 'foreign-or-unknown', sourceUrl: 'https://foreign.test/part.glb' });
    expect(() => assertIntegrationTrust(f.host, f.source, f.visible), 'foreign permission cannot survive becoming local')
      .toThrow(expect.objectContaining({ code: 'integration-trust-lower' }));
  });

  it('refuses missing live trust, a pending occurrence and a source script hidden by the live bake', () => {
    const f = fixture();
    expect(() => assertIntegrationTrust(f.host, f.source), 'no live occurrence')
      .toThrow(expect.objectContaining({ code: 'integration-trust-unknown' }));
    vi.spyOn(f.host.placements, 'instanceOf').mockReturnValue(null);
    Object.defineProperty(f.host.placements, 'state', { value: 'materializing', configurable: true });
    expect(() => assertIntegrationTrust(f.host, f.source, f.visible), 'pending occurrence')
      .toThrow(expect.objectContaining({ code: 'integration-reference-loading' }));
    vi.restoreAllMocks(); f.source.userData.realvirtual.WebComponent = {};
    expect(() => assertIntegrationTrust(f.host, f.source, f.visible), 'source script absent from visible content')
      .toThrow(expect.objectContaining({ code: 'integration-trust-unknown' }));
  });

  it('refuses script patches on a disabled retained reference before they can lose their originating permission', () => {
    const f = fixture(); const child = new Group(); child.name = 'DisabledChild';
    setAssetReference(child, { assetId: 'child', enabled: false });
    setAssetOverrides(child, { byAddress: { '#script': { WebComponent: { Script: 'untrusted' } } } });
    f.source.add(child);
    expect(() => assertIntegrationTrust(f.host, f.source, f.visible), 'source-owned script override on unmaterialized child')
      .toThrow(expect.objectContaining({ code: 'integration-script-overrides' }));
  });
});

describe('one shared A2 reason at the base-switch entry', () => {
  function subject() {
    vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue(backend as never);
    const document = { inTransaction: false, transactionOpen: false };
    return { document, store: { document, projectionSuspended: false,
      getSnapshot: () => ({ draft: {} }), isTransient: () => false },
      viewer: { currentModelScope: null, modelProvenance: { trusted: true }, logicRunState: 'active' } };
  }
  it.each([
    ['integration-transaction', (s: ReturnType<typeof subject>) => { s.document.inTransaction = true; s.document.transactionOpen = true; }],
    ['integration-editor-open', (s: ReturnType<typeof subject>) => { s.store.projectionSuspended = true; }],
    ['integration-no-document', (s: ReturnType<typeof subject>) => { s.store.getSnapshot = () => ({ draft: null as never }); }],
    ['integration-transient-document', (s: ReturnType<typeof subject>) => { s.store.isTransient = () => true; }],
    ['integration-foreign-document', (s: ReturnType<typeof subject>) => { s.viewer.currentModelScope = {} as never; }],
    ['integration-read-only-document', () => { backend.writable = false; }],
    ['integration-variant-active', () => { setVariantInScene(true); }],
  ] as const)('%s', (code, arrange) => {
    const s = subject(); arrange(s);
    const error = SceneBaseSwitch.prototype.refusalError.call(s as unknown as SceneBaseSwitch);
    expect(error, JSON.stringify({ code, error: error?.message })).toBeInstanceOf(IntegrationRefusal);
    expect(error?.code, `expected code=${code}, actual=${error?.code}`).toBe(code);
    expect(error?.message, `shared reason for ${code}`).toBe(INTEGRATION_REFUSALS[code]);
  });
  it.each([
    ['an open transaction that is not collecting is refused too', 'integration-transaction'],
  ] as const)('%s', async (_name, code) => {
    const s = subject();
    const document = new RvDocument({ id: 'integration', name: 'Integration', mode: 'scene',
      executor: { applyForward: async () => {}, applyInverse: async () => {} } });
    s.store.document = document;
    const token = document.beginTransaction('Integration admission');
    const settling = document.endTransaction(token);
    try {
      expect(document.inTransaction, 'collection ended before the queued commit').toBe(false);
      expect(document.transactionOpen, 'the queued commit still holds the document').toBe(true);
      const error = SceneBaseSwitch.prototype.refusalError.call(s as unknown as SceneBaseSwitch);
      expect(error, JSON.stringify({ code, error: error?.message })).toBeInstanceOf(IntegrationRefusal);
      expect(error?.code, `expected code=${code}, actual=${error?.code}`).toBe(code);
      expect(error?.message, `shared reason for ${code}`).toBe(INTEGRATION_REFUSALS[code]);
    } finally {
      await settling;
      document.dispose();
    }
  });
});

describe('only marker bakes and verified base reads qualify for a local mark', () => {
  async function reload(bytes: ArrayBuffer, transient: boolean) {
    const workspace = { id: 'doc', documentId: 'doc', name: 'Doc', transient, base: { kind: 'empty' as const }, createdAt: '' };
    let loaded: ArrayBuffer | undefined;
    const viewer = { loadScene: vi.fn(async (_scene: unknown, _progress: unknown, opts: { data: ArrayBuffer }) => { loaded = opts.data; }) };
    await reprojectFromBaseBytes(viewer as never, { workspace: () => workspace,
      ensureBaseBytes: async () => bytes, settings: () => ({}), setLoading: () => {},
      installBodyUrl: () => 'blob:test', adoptFromLoadedGlb: () => {} } as never, { bytes, ops: [] });
    return loaded!;
  }
  it('does not grant local origin to arbitrary override bytes or their copies, and never to a transient workspace', async () => {
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    expect(byteOriginOf(await reload(bytes, false)).originClass, 'arbitrary over.bytes').toBe('foreign-or-unknown');
    recordIntegrationBase(bytes);
    expect(byteOriginOf(await reload(bytes.slice(0), false)).originClass, 'copy has no exact buffer proof').toBe('foreign-or-unknown');
    expect(byteOriginOf(await reload(bytes, true)).originClass, 'transient with genuine marker proof').toBe('foreign-or-unknown');
    expect(byteOriginOf(await reload(bytes, false)).originClass, 'owned genuine marker bake').toBe('local-input');
  });
  it('hashes the bytes of a stored base before attaching any proof; damaged bytes are never loaded locally', async () => {
    const content = new Uint8Array([1, 2, 3]);
    const digest = createHash('sha256').update(content).digest('hex');
    const io = { readSceneGlbBody: vi.fn(async () => ({ glb: content, revision: digest })) } as unknown as BaseStoreIo;
    const bases = new SceneBaseStore({ io: async () => io, draftSlot: () => 'draft/doc', name: () => 'Doc', onSettled: () => {} });
    bases.entries.set('marker', { slot: 'draft/~base/doc/marker', sha256: digest, size: 3 });
    const good = await bases.read('marker');
    expect(good, `expected stored sha=${digest}`).not.toBeNull();
    expect(isIntegrationBase(good!), `verified sha=${digest}`).toBe(true);
    expect(byteOriginOf(await reload(good!, false)).originClass, 'verified base load').toBe('local-input');
    content[0] = 99;
    const damaged = await bases.read('marker');
    expect(damaged, `pointer sha=${digest}, bytes=${[...content]}`).toBeNull();
    expect(bases.entries.has('marker'), 'damaged marker removed from session registry').toBe(false);
    expect(byteOriginOf(await reload(content.buffer, false)).originClass, 'tampered stored bytes lack proof').toBe('foreign-or-unknown');
  });
});
