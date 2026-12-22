// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Rule 5a. A checked response survives the viewer's own object URL and edits.
// A caller-provided identity, copied body or key alone cannot confer trust.

import { afterEach, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D, Scene } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { WebComponentPlugin } from '../src/plugins/web-component-plugin';
import {
  bundledDemoScriptTrust, byteOriginOf, carryByteOrigin, classifyByteOrigin, createDocumentUrl,
  fetchedUrlOf, readTrackedBody, restoreCodeOrigin, trustedCodeOrigin,
} from '../src/core/engine/rv-script-trust';
import { digestOfBytes } from '../src/core/share/rv-share-trust-store';
import { answerCodeConsent, pendingCodeConsent, registerCodeConsentHost } from '../src/core/project/rv-code-consent';
import { deriveMasterKey, encryptGlb, FRAGMENT_BYTES, verifyKey } from '../src/core/persistence/rv-crypto-utils';
import { clearSessionKeys, decryptServedBytes, setSessionKey } from '../src/core/persistence/rv-served-bytes';
import { resetSidecarProbeCache } from '../src/core/engine/rv-scene-loader';
import { makeDraftScene } from '../src/core/hmi/scene/rv-scene-types';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import type { RvScenePrimitiveOp } from '../src/core/ops/rv-unified-ops';

const FIXTURE_URL = '/p/unregistered/TrustFixture.glb';
const CODE = `function setup(self) { self.statValue('Demo', 1); return {}; }`;
const WEB_COMPONENT = { Active: true, ApiVersion: 1, Language: 'js', TypeId: 'TrustTest', Code: CODE };

let handle: TestViewerHandle | null = null;
afterEach(() => { handle?.dispose(); handle = null; vi.restoreAllMocks(); resetSidecarProbeCache(); });

async function scriptedGlb(): Promise<ArrayBuffer> {
  const root = new Group(); root.name = 'TrustAsset';
  const node = new Object3D(); node.name = 'Monitor';
  node.userData.realvirtual = { WebComponent: { ...WEB_COMPONENT } };
  root.add(node);
  return objectToGlb(root);
}

// Synthetic warm HTTP input. The loader still reads a real response from a
// viewer-owned object URL. Direct HTTP is covered in script-trust-boot.
async function cachedBytes(bytes: ArrayBuffer, url: string) {
  const digest = await digestOfBytes(bytes);
  if (!digest) throw new Error('Missing fixture digest');
  const cached = new Blob([bytes]);
  restoreCodeOrigin(cached, { ...classifyByteOrigin(url), digest }, url);
  carryByteOrigin(bytes, byteOriginOf(cached));
  return bytes;
}

let lease: Awaited<ReturnType<typeof createDocumentUrl>> | undefined;
let sidecarText: string | undefined;
afterEach(() => { lease?.release(); lease = undefined; sidecarText = undefined; clearSessionKeys(); });

async function serveFixture(encrypted: boolean) {
  const scene = new Scene(); scene.name = 'TrustFixture';
  const body = new Mesh(new BoxGeometry(), new MeshStandardMaterial()); body.name = 'Body';
  scene.add(body);
  try {
    const url = new URL(FIXTURE_URL, location.href);
    const source = await objectToGlb(scene);
    let bytes: ArrayBuffer;
    if (encrypted) {
      const salt = new Uint8Array(16).fill(3), fragment = new Uint8Array(FRAGMENT_BYTES).fill(6);
      const envelope = await encryptGlb(source, 'test', fragment, { salt, iterations: 1000 });
      const key = await deriveMasterKey('test', fragment, salt, 1000);
      expect(await verifyKey(envelope, key)).toBe(true);
      setSessionKey(salt, key);
      bytes = await decryptServedBytes(await cachedBytes(envelope, url.href), url.href);
    } else bytes = await cachedBytes(source, url.href);
    lease = await createDocumentUrl(new Uint8Array(bytes), {
      manifest: byteOriginOf(bytes), closed: false, releases: new Set(),
    });
    const realFetch = globalThis.fetch.bind(globalThis);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input, location.href).pathname;
      if (path === FIXTURE_URL) return realFetch(lease!.url, init);
      if (path === '/p/unregistered/TrustFixture.kin.json') {
        return sidecarText === undefined ? new Response(null, { status: 404 })
          : new Response(sidecarText, { headers: { 'content-type': 'application/json' } });
      }
      return realFetch(input, init);
    });
  } finally { body.geometry.dispose(); body.material.dispose(); }
}

async function trackedFixtureBytes(): Promise<ArrayBuffer> {
  const buf = await readTrackedBody(await fetch(FIXTURE_URL));
  expect(fetchedUrlOf(buf)).toBe(lease!.url);
  expect(trustedCodeOrigin(byteOriginOf(buf))).toBe(true);
  return buf;
}

/** Puts a script node under the loaded root BEFORE the web-component plugin wires (registered first). */
const injector: RVViewerPlugin = {
  id: 'test-script-injector',
  onModelLoaded(result: LoadResult) {
    const node = new Object3D(); node.name = 'InjectedMonitor';
    node.userData.realvirtual = { WebComponent: { ...WEB_COMPONENT } };
    result.root.add(node);
  },
};

async function viewerWith(allowScripts: boolean, inject = false, encrypted = false): Promise<{ plugin: WebComponentPlugin; logs: () => string }> {
  handle = await createTestViewer('webgl', { desRunner: false });
  if (!lease) await serveFixture(encrypted);
  if (inject) handle.viewer.use(injector);
  const plugin = new WebComponentPlugin({ allowScripts });
  handle.viewer.use(plugin);
  const info = vi.spyOn(console, 'info');
  return { plugin, logs: () => info.mock.calls.map(c => String(c[0])).filter(s => s.includes('[web-component]')).join('\n') };
}

const trustOf = () => bundledDemoScriptTrust(handle!.viewer.currentModelSource ?? null);

it('runs a document with verified byte origin without ?scripts and logs why', async () => {
  const { plugin, logs } = await viewerWith(false, true);
  await handle!.viewer.loadModel(FIXTURE_URL, { data: await trackedFixtureBytes() });
  await plugin.whenWired();
  expect(trustOf()).toEqual({ trusted: true, reason: 'verified document origin' });
  expect(plugin.instances.map(i => i.nodePath).some(p => p.endsWith('InjectedMonitor'))).toBe(true);
  expect(logs()).toContain('execution enabled: verified document origin');
}, 90_000);

it('a caller cannot forge provenance: same URL string, plain data, other origin all stay gated', async () => {
  for (const [url, extra] of [
    // The pre-review hole: a caller-supplied source string is no longer an option at all.
    ['/demo-realvirtual/TrustAsset.glb', { fetchedFrom: '/demo-realvirtual/TrustAsset.glb' }],
    ['/demo-realvirtual/TrustAsset.glb', {}],
    ['https://evil.example/demo-realvirtual/TrustAsset.glb', {}],
  ] as Array<[string, Record<string, unknown>]>) {
    const { plugin, logs } = await viewerWith(false);
    await handle!.viewer.loadModel(url, { data: await scriptedGlb(), ...extra } as never);
    await plugin.whenWired();
    expect(plugin.instances, url).toHaveLength(0);
    expect(handle!.viewer.currentModelSource?.sourceUrl, url).toBeNull();
    expect(trustOf(), url).toEqual({ trusted: false, reason: 'unverified document origin' });
    expect(logs()).toContain('execution disabled (trust gate, plan-210 §10; foreign or unknown origin)');
    handle?.dispose(); handle = null;
  }
}, 90_000);

it('trust never leaks to a later load — a copy of the same bytes, a failed load', async () => {
  await viewerWith(false);
  const v = handle!.viewer;
  await v.loadModel(FIXTURE_URL, { data: await trackedFixtureBytes() });
  expect(trustOf().trusted).toBe(true);
  // The same bytes copied into a new buffer carry no token.
  const copy = (await trackedFixtureBytes()).slice(0);
  await v.loadModel(FIXTURE_URL, { data: copy });
  expect(v.currentModelSource?.sourceUrl).toBeNull();
  expect(trustOf().trusted).toBe(false);
  // Trusted again, then a load that fails: the failed load leaves no trusted source behind.
  await v.loadModel(FIXTURE_URL, { data: await trackedFixtureBytes() });
  expect(trustOf().trusted).toBe(true);
  await expect(v.loadModel('broken.glb', { data: new ArrayBuffer(16) })).rejects.toBeTruthy();
  expect(trustOf().trusted).toBe(false);
}, 90_000);

it('editedScene and a placement edit via loadScene retain the verified document origin', async () => {
  const { plugin } = await viewerWith(false, true);
  const v = handle!.viewer;
  await v.loadModel(FIXTURE_URL, { data: await trackedFixtureBytes(), editedScene: true });
  await plugin.whenWired();
  expect(trustOf()).toEqual({ trusted: true, reason: 'verified document origin' });
  expect(plugin.instances).toHaveLength(1);
  const scene = makeDraftScene({ kind: 'builtin', url: FIXTURE_URL, label: 'Demo' }, 'Demo');
  const T0: [number, number, number] = [0, 0, 0];
  scene.edits.ops = [{
    id: 'op_trust_1', ts: Date.now(), schemaV: 1, kind: 'addPlacement',
    placement: { id: 'plc-added', catalogId: 'cat:x', glbUrl: 'x.glb', label: 'X', position: T0, rotation: T0, scale: [1, 1, 1] },
  } as unknown as RvScenePrimitiveOp];
  await v.loadScene(scene, undefined, { data: await trackedFixtureBytes() }).catch(() => { /* planner absent: the op may refuse */ });
  expect(v.currentModelSource?.hasPlacementEdits).toBe(true);
  expect(trustOf()).toEqual({ trusted: true, reason: 'verified document origin' });
}, 90_000);

it('share-main runs its own document on the separate share rule for this load only', async () => {
  const { plugin, logs } = await viewerWith(false, true);
  const v = handle!.viewer;
  await v.loadModel('https://files.example.org/TrustAsset.glb', {
    data: await scriptedGlb(), selfContained: true, trust: { trusted: false }, scriptTrust: 'share-main',
  });
  await plugin.whenWired();
  // The main document exception is independent of origin evidence.
  expect(trustOf()).toEqual({ trusted: false, reason: 'untrusted share load' });
  expect(plugin.instances.map(i => i.node.name).sort()).toEqual(['InjectedMonitor', 'Monitor']);
  expect(logs()).toContain('execution enabled: shared link (main document only)');
  // The next load of the same bytes without the option is gated again.
  await v.loadModel('https://files.example.org/TrustAsset.glb', {
    data: await scriptedGlb(), selfContained: true, trust: { trusted: false },
  });
  await plugin.whenWired();
  expect(plugin.instances).toHaveLength(0);
  expect(plugin.scriptsAllowed).toBe(false);
}, 90_000);

it('?scripts cannot authorize anonymous bytes without a consent host', async () => {
  const { plugin, logs } = await viewerWith(true);
  await handle!.viewer.loadModel('dropped.glb', { data: await scriptedGlb() });
  await plugin.whenWired();
  expect(plugin.instances).toHaveLength(0);
  expect(logs()).toContain('execution disabled');
}, 90_000);

it('a URL load without data is trusted from the loader fetch, and reloadModel keeps it', async () => {
  const { plugin, logs } = await viewerWith(false, true);
  const v = handle!.viewer;
  await v.loadModel(FIXTURE_URL);
  await plugin.whenWired();
  expect(v.currentModelSource?.sourceUrl).toBe(lease!.url);
  expect(trustOf()).toEqual({ trusted: true, reason: 'verified document origin' });
  expect(plugin.instances.map(i => i.nodePath).some(p => p.endsWith('InjectedMonitor'))).toBe(true);
  expect(logs()).toContain('execution enabled: verified document origin');
  // The source facts are frozen: a consumer cannot rewrite what the rule reads.
  expect(Object.isFrozen(v.currentModelSource)).toBe(true);
  await v.reloadModel();
  await plugin.whenWired();
  expect(trustOf()).toEqual({ trusted: true, reason: 'verified document origin' });
  expect(plugin.instances.map(i => i.nodePath).some(p => p.endsWith('InjectedMonitor'))).toBe(true);
}, 90_000);

it.each([false, true])('no-op and WebComponent sidecars preserve the document origin, encrypted=%s', async encrypted => {
  const { plugin } = await viewerWith(false, false, encrypted);
  const v = handle!.viewer;
  await v.loadModel(FIXTURE_URL);
  expect(trustOf().trusted).toBe(true);
  const rootName = v.currentModelRoot!.name;
  expect(rootName).toBeTruthy();
  const sidecar = (target: string) => JSON.stringify({
    behaviors: [{ target, type: 'WebComponent', props: { ...WEB_COMPONENT } }],
  });
  // A sidecar whose targets match nothing changes nothing: trust stays.
  resetSidecarProbeCache();
  sidecarText = sidecar('NoSuchNode_xyz');
  await v.loadModel(FIXTURE_URL);
  expect(v.currentModelSource?.hasSidecar).toBe(false);
  expect(trustOf().trusted).toBe(true);
  resetSidecarProbeCache();
  sidecarText = sidecar(rootName);
  await v.loadModel(FIXTURE_URL);
  expect(v.currentModelSource?.hasSidecar).toBe(true);
  await plugin.whenWired();
  expect(trustOf()).toEqual({ trusted: true, reason: 'verified document origin' });
  expect(plugin.instances).toHaveLength(1);
}, 90_000);

it('a polluting sidecar (type __proto__) cannot plant a WebComponent into a later trusted load', async () => {
  const { plugin } = await viewerWith(false);
  const v = handle!.viewer;
  await v.loadModel(FIXTURE_URL);
  const rootName = v.currentModelRoot!.name;
  const payload = `{"behaviors":[{"target":${JSON.stringify(rootName)},"type":"__proto__","props":{"WebComponent":`
    + `{"Active":true,"Code":"function setup(self) { self.statValue('Pwned', 1); return {}; }"}}}]}`;
  sidecarText = payload;
  try {
    resetSidecarProbeCache();
    await v.loadModel(FIXTURE_URL);
    await plugin.whenWired();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'WebComponent')).toBe(false);
    sidecarText = undefined;
    // The following load must have no inherited WebComponent.
    resetSidecarProbeCache();
    await v.loadModel(FIXTURE_URL);
    await plugin.whenWired();
    expect(trustOf().trusted).toBe(true);
    expect(plugin.instances).toHaveLength(0);
    expect(({} as Record<string, unknown>).WebComponent).toBeUndefined();
  } finally {
    delete (Object.prototype as unknown as Record<string, unknown>).WebComponent;
  }
}, 90_000);

it.each(['foreign', 'unknown'])('an edited %s body still asks before any instance starts', async kind => {
  const { plugin } = await viewerWith(false);
  const off = registerCodeConsentHost('script');
  try {
    const bytes = await scriptedGlb();
    if (kind === 'foreign') await cachedBytes(bytes, 'https://origin-b.test/part.glb');
    await handle!.viewer.loadModel(FIXTURE_URL, { data: bytes, editedScene: true, selfContained: true });
    expect(pendingCodeConsent()).toMatchObject({
      kind: 'script', origin: kind === 'foreign' ? 'https://origin-b.test' : null,
    });
    expect(plugin.instances).toHaveLength(0);
    answerCodeConsent(pendingCodeConsent()!.id, false);
    await plugin.whenWired();
    expect(plugin.instances).toHaveLength(0);
  } finally { off(); }
}, 90_000);

it('requires a verified key and authenticated encrypted body even on the viewer origin', async () => {
  const { plugin } = await viewerWith(false);
  const url = new URL(FIXTURE_URL, location.href).href;
  const salt = new Uint8Array(16).fill(7), fragment = new Uint8Array(FRAGMENT_BYTES).fill(9);
  const encrypted = await encryptGlb(new Uint8Array(await scriptedGlb()), 'test', fragment, { salt, iterations: 1000 });
  const envelope = await cachedBytes(encrypted, url);
  clearSessionKeys();
  try {
    await expect(decryptServedBytes(envelope, url)).rejects.toThrow();
    const wrong = await deriveMasterKey('wrong', fragment, salt, 1000);
    setSessionKey(salt, wrong);
    await expect(decryptServedBytes(envelope, url)).rejects.toThrow();
    expect(plugin.instances).toHaveLength(0);
    const key = await deriveMasterKey('test', fragment, salt, 1000);
    expect(await verifyKey(envelope, key)).toBe(true);
    setSessionKey(salt, key);
    const plain = await decryptServedBytes(envelope, url);
    await handle!.viewer.loadModel(url, {
      data: plain, editedScene: true, preserveHierarchy: true, selfContained: true,
    });
    expect(handle!.viewer.currentModelSource).toMatchObject({ authoring: true, hasPlacementEdits: true });
    await plugin.whenWired();
    expect(trustOf()).toEqual({ trusted: true, reason: 'verified document origin' });
    expect(plugin.instances).toHaveLength(1);
    expect(pendingCodeConsent()).toBeNull();

    const path = plugin.instances[0].nodePath;
    const edited = CODE + '\n// browser override';
    await handle!.viewer.loadModel(url, {
      data: await decryptServedBytes(envelope, url), preserveHierarchy: true, selfContained: true,
      overlay: { $schema: 'rv-extras-overlay/1.0', $source: 'test',
        nodes: { [path]: { WebComponent: { Code: edited } } } },
    });
    await plugin.whenWired();
    expect(handle!.viewer.currentModelSource?.hasOverlay).toBe(true);
    expect(trustOf()).toEqual({ trusted: true, reason: 'verified document origin' });
    expect(plugin.instances).toHaveLength(1);
    expect(plugin.instances[0].node.userData.realvirtual.WebComponent.Code).toBe(edited);
    expect(pendingCodeConsent()).toBeNull();
  } finally { clearSessionKeys(); }
}, 90_000);

it('a hosted share-main cannot pass 5a to a hosted child', async () => {
  const { plugin } = await viewerWith(false);
  const viewer = handle!.viewer;
  const url = location.origin + '/p/codeB/shared.glb';
  const data = await cachedBytes(await scriptedGlb(), url);
  await viewer.loadModel(url, { data, selfContained: true, trust: { trusted: false }, scriptTrust: 'share-main' });
  await plugin.whenWired();
  expect(trustOf()).toEqual({ trusted: false, reason: 'untrusted share load' });
  expect(plugin.instances).toHaveLength(1);
  const root = new Group(); root.userData._layoutId = 'share-child';
  carryByteOrigin(root, byteOriginOf(data));
  expect(trustedCodeOrigin(byteOriginOf(root))).toBe(true);
  const node = new Object3D(); node.name = 'ChildScript';
  node.userData.realvirtual = { WebComponent: { ...WEB_COMPONENT } };
  root.add(node);
  viewer.currentModelRoot!.add(root);
  viewer.emit('layout-content-added', { root } as never);
  await plugin.whenWired();
  expect(plugin.instances.map(instance => instance.node.name)).toEqual(['Monitor']);
  expect(viewer.modelProvenance.trusted).toBe(false);
}, 90_000);
