// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Trusted content: browser half, real viewer/GLTFLoader/ModelCache/PlacementInstancer.
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D, Scene } from 'three';
import { createTestViewer } from './create-test-viewer';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { WebComponentPlugin } from '../../src/plugins/web-component-plugin';
import { LayoutPlannerPlugin } from '../../src/plugins/layout-planner';
import { initSceneStore } from '../../src/core/hmi/scene/scene-store-singleton';
import { commandRegistry } from '../../src/core/hmi/rv-command-registry';
import { checkTrustedCode } from '../../src/core/engine/rv-content-code-trust';
import { setTrustedCodeSources, trustedCodeSources } from '../../src/core/project/rv-trusted-code-sources';
import { byteOriginOf } from '../../src/core/engine/rv-script-trust';
import { computeCodeHash } from '../../src/core/engine/rv-parametric-hash';
import { nativeConsentKey } from '../../src/core/engine/rv-native-consent-key';
import { resolveFamilyInputs } from '../../src/core/engine/rv-parametric-family';
import { requireParametricGeneratorConsent } from '../../src/core/engine/rv-parametric-consent';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { setAssetOverrides, setAssetReference } from '../../src/core/engine/rv-asset-reference';
import { _resetCodeConsentForTests, answerCodeConsent, pendingCodeConsent, registerCodeConsentHost } from '../../src/core/project/rv-code-consent';
import { clearCadGlbCache } from '../../src/core/import/rv-cad-glb-cache';
import { computeWebComponentNodePath } from '../../src/core/engine/rv-web-component-registry';
import { scratchAssetDocument } from './scratch-asset-document';
import { regenerateParametric } from '../../src/core/editor/rv-parametric-regenerate';
import { RVScriptHost } from '../../src/core/engine/rv-script-host';

const SCRIPT = "function setup(self) { self.signal('Spike.Started').set(true); return {}; }";
const GENERATOR = `function generate(v) { return { instances: [{ part: 'Body', name: 'Body',
  positionMm: [v.L, 0, 0] }], nodes: [], messages: [] }; }`;
const OVERRIDE_SCRIPT = SCRIPT + '\n// outer override';
const OVERRIDE_GENERATOR = GENERATOR + '\n// sidecar override';
const handle = await createTestViewer('webgl', { desRunner: false });
const viewer = handle.viewer;
viewer.runtime.setPaused('spike', true);
let scriptHost: Promise<RVScriptHost> | undefined;
let hostBarrier: Promise<void> | undefined;
let hostRequested = false;
viewer.use({ id: 'spike-signals', order: -1, onModelLoaded(result) {
  result.signalStore.register('Spike.Started', 'Spike/Started', false, 'PLCInputBool');
} });
const scripts = new WebComponentPlugin({ allowScripts: false, callDeadlineMs: 200,
  createHost: () => { hostRequested = true; return scriptHost ??= (async () => { await hostBarrier; return RVScriptHost.create(); })(); } });
viewer.use(scripts);
const planner = new LayoutPlannerPlugin({ catalogUrls: [] });
viewer.use(planner);
const scenes = initSceneStore(viewer);
registerCodeConsentHost('script');

function state() {
  const pending = pendingCodeConsent();
  return { instances: scripts.instances.length, started: viewer.signalStore?.get('Spike.Started'),
    consent: pending ? { kind: pending.kind, origin: pending.kind === 'script' ? pending.origin : null } : null,
    grants: localStorage.getItem('rv-project-code-consent') };
}
function codeInTree() {
  const codes: Array<{ kind: 'Sandbox' | 'WebComponent'; code: string }> = [];
  viewer.currentModelRoot?.traverse(node => {
    const rv = node.userData.realvirtual;
    if (typeof rv?.WebComponent?.Code === 'string') codes.push({ kind: 'WebComponent', code: rv.WebComponent.Code });
    if (typeof rv?.ParametricComponent?.Code === 'string') codes.push({ kind: 'Sandbox', code: rv.ParametricComponent.Code });
  });
  return codes;
}

export const spike = {
  state,
  getSources() { return [...trustedCodeSources()]; },
  setSources(origins: string[]) { setTrustedCodeSources(origins); },
  async reset(origins: string[]) {
    _resetCodeConsentForTests(); registerCodeConsentHost('script');
    setTrustedCodeSources([]); setTrustedCodeSources(origins); await clearCadGlbCache();
  },
  async fixture(partUrl: string, override = false, includeScript = true, sourceAttempt = false) {
    const root = new Scene(); root.name = 'SpikeAsset';
    if (sourceAttempt) root.userData.realvirtual = { TrustedCodeSources: [new URL(partUrl).origin],
      Settings: { trustedCodeSources: [new URL(partUrl).origin] } };
    const material = new MeshStandardMaterial();
    const body = new Mesh(new BoxGeometry(0.01, 0.01, 0.01), material); body.name = 'Frame'; root.add(body);
    const script = new Object3D(); script.name = 'Script'; setNodeId(script, 'spike-script');
    if (includeScript) script.userData.realvirtual.WebComponent = { Active: true, Code: SCRIPT };
    root.add(script);
    const family = new Group(); family.name = 'Family'; setNodeId(family, 'spike-family');
    family.userData.realvirtual.ParametricComponent = { ApiVersion: 1, Runtime: 'Sandbox', Code: GENERATOR,
      CodeHash: await computeCodeHash(GENERATOR), Values: { L: 100 },
      Params: [{ Name: 'L', Type: 'number', Unit: 'mm', Default: 100 }] };
    const parts = new Group(); parts.name = '_Parts';
    const part = new Mesh(new BoxGeometry(10, 10, 10), material); part.name = 'Body'; parts.add(part);
    const generated = new Group(); generated.name = '_Generated'; generated.add(part.clone());
    family.add(parts, generated); root.add(family);
    family.userData.realvirtual.ParametricComponent.BakedInputHash = (await resolveFamilyInputs(family)).inputHash;
    const outer = new Scene(); outer.name = 'ForeignOuter';
    const ref = new Object3D(); ref.name = 'LibraryPart'; setNodeId(ref, 'spike-reference');
    setAssetReference(ref, { assetId: 'spike-library-part', path: partUrl });
    if (override) setAssetOverrides(ref, { byAddress: { '#spike-script': { WebComponent: { Code: OVERRIDE_SCRIPT } } } });
    outer.add(ref, body.clone());
    return { asset: Array.from(new Uint8Array(await objectToGlb(root))),
      outer: Array.from(new Uint8Array(await objectToGlb(outer))),
      sidecar: JSON.stringify({ behaviors: [
        { target: 'Script', type: 'WebComponent', overwrite: true, props: { Code: OVERRIDE_SCRIPT } },
        { target: 'Family', type: 'ParametricComponent', overwrite: true, props: { Code: OVERRIDE_GENERATOR } },
      ] }),
      keys: { script: await nativeConsentKey('WebComponent', SCRIPT), generator: await nativeConsentKey('Sandbox', GENERATOR) } };
  },
  async open(url: string) {
    await viewer.loadModel(url);
    await viewer.placements.whenMaterialized();
    await scriptHost;
    // Drain plugin event work without joining an unanswered dialog.
    await new Promise(resolve => setTimeout(resolve, 20));
    return { ...state(), codes: await Promise.all(codeInTree().map(async value => ({ ...value,
      key: await nativeConsentKey(value.kind, value.code), trusted: await checkTrustedCode(value.kind, value.code) }))) };
  },
  async wired() { await scripts.whenWired(); return state(); },
  async reloadArgumentOverride() {
    const instance = scripts.instances[0];
    const reloading = scripts.reloadOrCreate(instance.nodePath, OVERRIDE_SCRIPT);
    for (let i = 0; i < 200 && !pendingCodeConsent(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    const before = state();
    if (!pendingCodeConsent()) throw new Error('The supplied code override must ask');
    answerCodeConsent(pendingCodeConsent()!.id, false);
    return { before, allowed: await reloading, runningCode: scripts.instances[0]?.meta.code,
      storedCode: instance.node.userData.realvirtual.WebComponent.Code };
  },
  async liveNeighbours() {
    const first = scripts.instances[0];
    const neighbour = first.node.clone(); neighbour.name = 'Neighbour'; setNodeId(neighbour, 'trusted-neighbour');
    first.node.parent!.add(neighbour);
    const path = computeWebComponentNodePath(neighbour);
    if (!await scripts.reloadOrCreate(path, SCRIPT)) throw new Error('Known neighbour did not start');
    const changing = scripts.reloadOrCreate(path, OVERRIDE_SCRIPT);
    for (let i = 0; i < 200 && !pendingCodeConsent(); i++) await new Promise(r => setTimeout(r, 5));
    if (!pendingCodeConsent()) throw new Error('Unknown neighbour must ask');
    answerCodeConsent(pendingCodeConsent()!.id, true);
    if (!await changing) throw new Error('Approved unknown neighbour did not start');
    scripts.reload(first.nodePath, SCRIPT);
    const unknownRunning = viewer.untrustedScriptsRunning;
    const attaching = viewer.requestLiveAttach('interfaceActive');
    const kind = pendingCodeConsent()?.kind ?? null;
    if (pendingCodeConsent()) answerCodeConsent(pendingCodeConsent()!.id, false);
    return { unknownRunning, kind, attached: await attaching,
      code: scripts.instances.find(i => i.node === neighbour)?.meta.code };
  },
  async editorRace() {
    const family = viewer.currentModelRoot!.getObjectByName('Family')!;
    const path = viewer.registry!.getPathForNode(family)!;
    const doc = scratchAssetDocument(viewer, 'Trust race');
    setTrustedCodeSources([]);
    try {
      const pending = regenerateParametric({ viewer, doc }, path, { L: 913 });
      for (let i = 0; i < 200 && !pendingCodeConsent(); i++) await new Promise(r => setTimeout(r, 5));
      if (!pendingCodeConsent()) throw new Error('Editor gate did not ask');
      family.userData.realvirtual.ParametricComponent.Code = OVERRIDE_GENERATOR;
      answerCodeConsent(pendingCodeConsent()!.id, true);
      return await pending;
    } finally { doc.dispose(); }
  },
  async coldAttach(url: string) {
    let release!: () => void;
    hostBarrier = new Promise<void>(resolve => { release = resolve; });
    const load = viewer.loadModel(url);
    for (let i = 0; i < 200 && !hostRequested; i++) await new Promise(r => setTimeout(r, 5));
    if (!hostRequested) throw new Error('Host was not requested');
    viewer.setLiveAttachState('interfaceActive', true);
    release(); await load; await scripts.whenWired();
    return state();
  },
  async connectedLoad(url: string) {
    viewer.setLiveAttachState('interfaceActive', true);
    return spike.open(url);
  },
  async command(url: string, value: number, fresh = true) {
    if (fresh) {
      await scenes.openEmpty({ fresh: true }); planner.ensureAttached(viewer);
      viewer.runtime.setPaused('spike', true); viewer.resetSimulation();
      const entry = {
        id: 'spike-part', name: 'Part', category: 'custom' as const, glbUrl: url, thumbnailUrl: '', footprintMm: [100, 100] as [number, number],
      };
      planner.store.addCatalogDirect('spike://catalog', { version: '1.0', name: 'Spike', entries: [entry] });
      const id = await planner.placeComponent(entry, [0, 0, 0]);
      (window as unknown as { spikePlacement: string }).spikePlacement = id;
    }
    const id = (window as unknown as { spikePlacement: string }).spikePlacement;
    viewer.runtime.setPaused('spike', true); viewer.resetSimulation();
    // A fresh page loads the parametric modules and bakes the variant first: 15-20 s on the test machine.
    // Below the product deadline (PARAMETRIC_COMMAND_DEADLINE_MS, 90 s); two commands still fit one 120 s test.
    const SET_PARAMS_TIMEOUT_MS = 45_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      commandRegistry.execute('layout.setParams', { id, values: { L: value } }, { viewer, origin: 'mcp' }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Content trust command timed out: ' + JSON.stringify(state()))), SET_PARAMS_TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(timer));
    const root = planner.getPlacedRootById(id)!;
    let code = '', values: unknown;
    root.traverse(node => { if (node.userData.realvirtual?.ParametricComponent) {
      code = node.userData.realvirtual.ParametricComponent.Code; values = node.userData.realvirtual.ParametricComponent.Values;
    } });
    const webCodes: Array<{ code: string; key: string }> = [];
    const sources: string[] = [];
    root.traverse(node => { if (node.userData.realvirtual?.WebComponent?.Code) sources.push(node.userData.realvirtual.WebComponent.Code); });
    for (const code of sources) webCodes.push({ code, key: await nativeConsentKey('WebComponent', code) });
    return { result, values, code, webCodes, key: await nativeConsentKey('Sandbox', code),
      stats: planner.modelCache.getParametricStats(), origin: byteOriginOf(root), ...state() };
  },
  async dropCachedOrigin(url: string) {
    let replaced = 0;
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) if (request.url === url) {
        const response = await cache.match(request);
        const headers = new Headers(response!.headers); headers.delete('x-rv-byte-origin-v1');
        await cache.put(request, new Response(await response!.blob(), { headers })); replaced++;
      }
    }
    return replaced;
  },
  async warmConsent() {
    let family: Object3D | undefined;
    const id = (window as unknown as { spikePlacement: string }).spikePlacement;
    planner.getPlacedRootById(id)?.traverse(node => { if (node.userData.realvirtual?.ParametricComponent) family = node; });
    if (!family) throw new Error('No family');
    const pending = requireParametricGeneratorConsent(viewer, family);
    for (let i = 0; i < 200 && !pendingCodeConsent(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    const before = state();
    if (!pendingCodeConsent()) throw new Error('Expected one warm consent request');
    if (pendingCodeConsent()) answerCodeConsent(pendingCodeConsent()!.id, true);
    await pending;
    return { before, after: state() };
  },
};
declare global { interface Window { trustedCodeSourcesTest: typeof spike } }
window.trustedCodeSourcesTest = spike;
