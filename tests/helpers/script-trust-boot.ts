// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Browser half of the real-HTTP boot tests. No provenance or loader doubles. */
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D, Scene } from 'three';
import { createTestViewer } from './create-test-viewer';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { ScriptConsentHost } from '../../src/core/hmi/ScriptConsentHost';
import { WebComponentPlugin } from '../../src/plugins/web-component-plugin';
import { initSceneStore } from '../../src/core/hmi/scene/scene-store-singleton';
import { getProjectStore } from '../../src/core/project/project-store';
import { getAppConfig, setAppConfig } from '../../src/core/rv-app-config';
import { deriveMasterKey, encryptGlb, FRAGMENT_BYTES } from '../../src/core/persistence/rv-crypto-utils';
import { setSessionKey } from '../../src/core/persistence/rv-served-bytes';
import { byteOriginOf, codeSourceOf } from '../../src/core/engine/rv-script-trust';
import { BundledBackend } from '../../src/core/project/backends/bundled-backend';
import { createEntryResolver, indexProjectEntries } from '../../src/core/library/project-library-entries';
import { revisionOfBytes } from '../../src/core/project/rv-scene-record';
import { ModelCache, getGlbBytes, getDecodeTimings, clearDecodeTimings, resolvedCacheKey } from '../../src/core/engine/rv-model-cache';
import { gltfLoader } from '../../src/core/engine/rv-glb-parse';
import { BakeRegistry } from '../../src/core/engine/rv-bake-registry';
import { PlacementInstancer } from '../../src/core/engine/rv-placement-instancer';
import { createPickBuildPort } from '../../src/core/engine/rv-pick-build-port';
import { RVUberMaterial } from '../../src/core/engine/rv-uber-material';
import { readSceneGlbBody } from '../../src/core/hmi/scene/rv-scene-glb-io';
import { answerCodeConsent, isCodeConsentOpen, pendingCodeConsent, registerCodeConsentHost,
  subscribeCodeConsent } from '../../src/core/project/rv-code-consent';
import { runtimeScriptConsentFor } from '../../src/core/project/rv-project-code-consent';
import { loadRuntimeScript, nativeCodeContext, preloadExternalPlugins, type RuntimeScriptConsent } from '../../src/core/rv-script-runtime-loader';
import { parametricGeneratorAllowed } from '../../src/core/engine/rv-parametric-consent';
import { getAssetReference, setAssetOverrides, setAssetReference } from '../../src/core/engine/rv-asset-reference';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { RVScriptHost } from '../../src/core/engine/rv-script-host';

const SALT = new Uint8Array(16).fill(7), FRAGMENT = new Uint8Array(FRAGMENT_BYTES).fill(9);
const CODE = "function setup(self) { self.signal('Boot.Started').set(true); return {}; }";
const handle = await createTestViewer('webgl', { desRunner: false });
const viewer = handle.viewer;
viewer.use({ id: 'boot-test-signals', order: -1, onModelLoaded(result) {
  result.signalStore.register('Boot.Started', 'Boot/Started', false, 'PLCInputBool');
} });
let scriptHost: Promise<RVScriptHost> | undefined;
const scripts = new WebComponentPlugin({ allowScripts: new URLSearchParams(location.search).has('scripts'),
  createHost: () => scriptHost ??= RVScriptHost.create() });
viewer.use(scripts);
const scenes = initSceneStore(viewer);
const projects = getProjectStore();
projects.attachToSceneStore(scenes);
const hostElement = document.createElement('div'); document.body.append(hostElement);
const host = createRoot(hostElement);
flushSync(() => host.render(createElement(ScriptConsentHost)));
// The eager host's registration effect must commit before the first load.
await new Promise(resolve => setTimeout(resolve, 0));

function state() {
  return { provenance: viewer.modelProvenance, transient: scenes.isTransient(),
    identity: scenes.documentIdentity(), instances: scripts.instances.length,
    untrustedRunning: viewer.untrustedScriptsRunning,
    started: viewer.signalStore?.get('Boot.Started'), consentOpen: isCodeConsentOpen(),
    draftBacked: scenes.getSnapshot().draftBacked };
}

export const boot = {
  state,
  configure(projectUrl: string, hostedDeploy = false) { setAppConfig({ projectUrl, hostedDeploy }); },
  async checkProjectCode(baseUrl = new URLSearchParams(location.search).get('projectUrl')!,
    allow = false, scriptRef = 'a.ts', externalFirst = false) {
    const backend = new BundledBackend({ baseUrl: new URL(baseUrl, location.href).href });
    const off = registerCodeConsentHost('project');
    let prompts = 0, imports = 0, sandboxPrompts = 0;
    const unsubscribe = subscribeCodeConsent(() => {
      const request = pendingCodeConsent();
      if (!request) return;
      if (request.kind === 'project') prompts++;
      else if (request.kind === 'script') sandboxPrompts++;
      answerCodeConsent(request.id, request.kind === 'project' && allow);
    });
    try {
      await backend.activate();
      const manifest = (await backend.readManifest())!;
      const documentOrigin = byteOriginOf((await backend.readDocument('model.glb'))!.bytes.buffer);
      const source = {
        opening: backend.codeOpening, documentOrigin,
        projectIdentity: { projectId: manifest.id, projectName: manifest.name ?? manifest.id,
          sourceOrigin: codeSourceOf(backend.codeOpening.manifest) ?? 'unknown' },
        readBytes: async (ref: string) => (await backend.readDocument(ref))!.bytes.buffer as ArrayBuffer,
      };
      const bundled = nativeCodeContext(source, 'a.ts', 'a.ts').verifiedOrigin;
      const consent: RuntimeScriptConsent = ctx =>
        runtimeScriptConsentFor(ctx.projectIdentity, ctx.scriptRef, ctx.verifiedOrigin, ctx.opening);
      const external = () => preloadExternalPlugins('model.glb', documentOrigin, viewer, () => true, { source, consent });
      if (externalFirst) await external();
      const runtime = await loadRuntimeScript(scriptRef, {
        source, consent,
        importer: async url => { imports++; return import(/* @vite-ignore */ url); },
      });
      const sandbox = await parametricGeneratorAllowed({}, documentOrigin, 'Sandbox', null,
        'function generate() { return { instances: [] }; }');
      if (!externalFirst) await external();
      return { prompts, imports, ran: runtime?.value === 42, bundled, sandbox, sandboxPrompts };
    } finally { unsubscribe(); off(); await backend.deactivate(); }
  },
  async fixture(encrypted: boolean, suffix = '') {
    const root = new Scene(); root.name = 'BootModel';
    const node = new Object3D(); node.name = 'BootScript' + suffix;
    node.userData.realvirtual = { WebComponent: { Active: true, Code: CODE } }; root.add(node);
    // Export an actual named scene with drawable content: unwrapGltfRoot stops
    // here, so BootScript stays a child through the regular placement bake.
    // WebComponent intentionally does not carry onto the placement root.
    const body = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()); body.name = 'BootBody';
    root.add(body);
    try {
      const bytes = await objectToGlb(root);
      return Array.from(new Uint8Array(encrypted
        ? await encryptGlb(new Uint8Array(bytes), 'test', FRAGMENT, { salt: SALT, iterations: 1000 }) : bytes));
    } finally { body.geometry.dispose(); (body.material as MeshStandardMaterial).dispose(); }
  },
  async open(url: string) { await scenes.openModelUrl(url, 'HTTP model'); return state(); },
  async referenceFixture(kind: 'reference-script' | 'code-override') {
    const asset = new Group(); asset.name = 'OwnAsset';
    const body = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()); body.name = 'Body';
    asset.add(body);
    const target = new Object3D(); target.name = 'OverrideTarget'; setNodeId(target, 'boot-override-target');
    if (kind === 'code-override') target.userData.realvirtual.WebComponent = {
      Active: true, Code: 'function setup(self) { return {}; }',
    };
    asset.add(target);
    const outer = new Group(); outer.name = 'OuterDocument';
    const reference = new Object3D(); reference.name = 'OwnAssetReference'; setNodeId(reference, 'boot-reference');
    setAssetReference(reference, { assetId: '', path: `${location.origin}/__trust_project/own-asset.glb` });
    if (kind === 'reference-script') reference.userData.realvirtual.WebComponent = { Active: true, Code: CODE };
    else setAssetOverrides(reference, { byAddress: { '#boot-override-target': { WebComponent: { Code: CODE } } } });
    outer.add(reference);
    // Avoid unwrapping the outer document onto its reference node too.
    const sibling = new Object3D(); sibling.name = 'OuterSibling'; outer.add(sibling);
    try {
      return { asset: Array.from(new Uint8Array(await objectToGlb(asset))),
        outer: Array.from(new Uint8Array(await objectToGlb(outer))) };
    } finally { body.geometry.dispose(); (body.material as MeshStandardMaterial).dispose(); }
  },
  async materialized() {
    // Exercise the viewer's actual deferred path, including its registration
    // and layout-content-added event, rather than manually placing the asset.
    await viewer.placements.whenMaterialized();
    // Join any runnable start without joining the unanswered consent wires.
    // This makes the regression fail on an actual instance on the old code,
    // even when the initial QuickJS download takes longer than a timer budget.
    await scriptHost;
    await new Promise(resolve => setTimeout(resolve, 0));
    const references: Array<{ origin: ReturnType<typeof byteOriginOf>; code?: string }> = [];
    viewer.currentModelRoot!.traverse(node => {
      if (getAssetReference(node)) references.push({ origin: byteOriginOf(node),
        code: node.userData.realvirtual?.WebComponent?.Code });
    });
    const codes: string[] = [];
    viewer.currentModelRoot!.traverse(node => {
      const code = node.userData.realvirtual?.WebComponent?.Code;
      if (typeof code === 'string') codes.push(code);
    });
    return { references, codes, ...state() };
  },
  async openFromQuery() {
    const url = new URLSearchParams(location.search).get('model');
    if (!url) throw new Error('Missing model URL');
    return boot.open(url);
  },
  async wired() { await scripts.whenWired(); return state(); },
  async project(encrypted: boolean, remoteBaseUrl = `${location.origin}/__trust_project/hosted/p/`) {
    setAppConfig({ ...getAppConfig(), encryption: { enabled: encrypted } });
    if (encrypted) setSessionKey(SALT, await deriveMasterKey('test', FRAGMENT, SALT, 1000));
    await projects.resolveActiveProject({ remoteBaseUrl,
      remoteRequired: true, workspaceDefault: false });
    await projects.hydrateProjectScenes();
    await scenes.openDocument('model', { updateUrl: false });
    return state();
  },
  async editAndAutosave() {
    await scenes.applyOp({ id: 'boot-edit', ts: Date.now(), schemaV: 1, kind: 'setField',
      nodePath: scripts.instances[0].nodePath, componentType: 'WebComponent', fieldName: 'Code',
      value: `${CODE}\n// edited draft`, prev: CODE });
    await scenes.flushAutosave();
    const body = await readSceneGlbBody('draft/model');
    return { savedDraft: !!body, dirty: scenes.getSnapshot().dirty };
  },
  async partFixtures(count: number, encrypted: boolean): Promise<Array<{ id: string; path: string; sha256: string; data: number[] }>> {
    return Promise.all(Array.from({ length: count }, async (_, i) => {
      const id = 'part-' + i;
      const bytes = new Uint8Array(await boot.fixture(false, id));
      const sha256 = await revisionOfBytes(bytes);
      const data = encrypted ? await encryptGlb(bytes, 'test', FRAGMENT, { salt: SALT, iterations: 1000 }) : bytes.buffer;
      return { id, path: id + '.glb', sha256, data: Array.from(new Uint8Array(data)) };
    }));
  },
  async releasePaths() {
    const backend = new BundledBackend({ baseUrl: location.origin + '/__trust_project/parts/' });
    await backend.activate();
    const leases: string[] = [], revoked: string[] = [];
    const revoke = URL.revokeObjectURL;
    URL.revokeObjectURL = url => { if (leases.includes(url)) revoked.push(url); revoke.call(URL, url); };
    const cache = new ModelCache(gltfLoader, { loadKinematicsSidecar: () => false });
    const acquire = async () => {
      const lease = (await backend.readDocumentUrl('part-0.glb'))!;
      leases.push(lease.url);
      return lease;
    };
    try {
      const failed = await acquire();
      const loadError = await cache.getOrLoadResolved('failure', async () => ({
        url: failed.url + '-invalid', revokeUrl: failed.release,
      })).then(() => false, () => true);
      const controller = new AbortController();
      const aborted = await acquire();
      const resolver = async () => ({ url: aborted.url, revokeUrl: aborted.release });
      const work = cache.getOrLoadResolved('shared', resolver, { signal: controller.signal });
      const survivor = cache.getOrLoadResolved('shared', resolver);
      controller.abort();
      const cancelled = await work.then(() => false, e => e.name === 'AbortError');
      await survivor;
      const switched = await acquire();
      await backend.deactivate();
      switched.release();
      return { loadError, cancelled, leases: leases.length,
        released: leases.every(url => revoked.filter(u => u === url).length === 1) };
    } finally { cache.dispose(); await backend.deactivate(); URL.revokeObjectURL = revoke; }
  },
  async parts(encrypted: boolean, count: number) {
    const backend = new BundledBackend({ baseUrl: location.origin + '/__trust_project/parts/' });
    await backend.activate();
    const index = indexProjectEntries(await backend.listDocuments(), backend, { keyBy: 'document' });
    const resolve = createEntryResolver(backend, index, 'Synthetic parts');
    const uber = new RVUberMaterial(false);
    const cache = new ModelCache(gltfLoader, { uber: () => uber, documentOpenId: () => viewer.documentOpenId,
      pickPort: () => createPickBuildPort({ createWorker: () => null }), loadKinematicsSidecar: () => false });
    const registry = new BakeRegistry();
    const instancer = new PlacementInstancer({ bakeRegistry: () => registry, isLive: () => true,
      registerDefault: () => {} });
    instancer.setModelCache(cache);
    const roots: Group[] = [];
    const started = scripts.instances.length;
    const leases: string[] = [], revoked: string[] = [];
    const revoke = URL.revokeObjectURL;
    URL.revokeObjectURL = url => { if (leases.includes(url)) revoked.push(url); revoke.call(URL, url); };
    const load = (i: number) => {
      const id = 'part-' + (i % count);
      return cache.getOrLoadBaked(resolvedCacheKey('project', 'parts', id), async () => {
        const handle = await resolve(id, 'place');
        if (handle.url.startsWith('blob:')) leases.push(handle.url);
        return handle;
      });
    };
    clearDecodeTimings();
    try {
      const assets = await Promise.all(Array.from({ length: 40 }, (_, i) => load(i)));
      const warm = await Promise.all(Array.from({ length: 40 }, (_, i) => load(i)));
      for (const [i, baked] of assets.entries()) {
        const root = instancer.createRoot(baked);
        const id = 'placed-' + i;
        const nested = i === 39;
        (nested ? roots[0] : viewer.currentModelRoot!).add(root);
        instancer.materialize(root, baked, { id, label: id, catalogId: id, pivot: false,
          ...(nested ? { nestedOf: 'placed-0' } : {}) });
        root.name = id;
        roots.push(root);
        viewer.emit('layout-content-added', { root } as never);
        if (i === 38) await scripts.whenWired(); // last child arrives after the earlier starts
      }
      await instancer.whenMaterialized();
      await scripts.whenWired();
      return { decodes: getDecodeTimings().length, starts: scripts.instances.length - started,
        same: warm.every((asset, i) => assets[i] === asset), open: isCodeConsentOpen(),
        liveClasses: [...new Set(roots.map(root => byteOriginOf(root).originClass))],
        leases: leases.length, released: leases.every(url => revoked.filter(u => u === url).length === 1),
        encrypted };
    } finally {
      for (const root of roots.reverse()) {
        viewer.emit('layout-content-removed', { root } as never);
        instancer.release(root);
        root.removeFromParent();
      }
      instancer.dispose();
      await backend.deactivate();
      URL.revokeObjectURL = revoke;
    }
  },
  async placement(url = `${location.origin}/__trust_project/hosted/p/placement.glb`) {
    const byteOrigin = byteOriginOf(await getGlbBytes(url));
    const uber = new RVUberMaterial(false);
    const cache = new ModelCache(gltfLoader, { uber: () => uber,
      pickPort: () => createPickBuildPort({ createWorker: () => null }), loadKinematicsSidecar: () => false });
    const registry = new BakeRegistry();
    const instancer = new PlacementInstancer({ bakeRegistry: () => registry, isLive: () => true,
      registerDefault: () => {} });
    instancer.setModelCache(cache);
    const baked = await cache.getOrLoadBaked(url);
    const placed = instancer.createRoot(baked); viewer.currentModelRoot!.add(placed);
    instancer.materialize(placed, baked, { id: 'http-placement', label: 'Placed', catalogId: url, pivot: false });
    let childScripts = 0;
    placed.traverse(node => {
      if (node !== placed && node.userData.realvirtual?.WebComponent) childScripts++;
    });
    viewer.emit('layout-content-added', { root: placed } as never);
    await instancer.whenMaterialized();
    return { bytes: byteOrigin, placed: byteOriginOf(placed), childScripts,
      rootScript: !!placed.userData.realvirtual?.WebComponent, ...state() };
  },
};

declare global { interface Window { trustBoot: typeof boot } }
window.trustBoot = boot;
