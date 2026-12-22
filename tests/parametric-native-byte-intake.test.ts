// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene, type Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { nativeByteGlb, nativeByteMacro, nativeByteDefinition, type NativeCarrier } from './helpers/native-byte-glb';
import { nativeConsentKey } from '../src/core/engine/rv-native-consent-key';
import { answerConsent, nativeGrants, NATIVE_GRANTS_STORAGE_KEY } from '../src/core/project/rv-native-grants';
import { allocateDocumentOpenId } from '../src/core/engine/rv-document-open';
import { closeNativeOpening } from '../src/core/project/rv-native-opening-lifecycle';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { parseGlbSubtree } from '../src/core/engine/rv-glb-parse';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { PlacementInstancer } from '../src/core/engine/rv-placement-instancer';
import { importObject } from '../src/core/import/rv-import-object';
import { parametricPlacementGate } from '../src/core/engine/rv-parametric-consent';
import { buildVariant } from '../src/core/engine/rv-parametric-family';
import { registerNativeRuleRunner, type NativeRuleRunner } from '../src/core/engine/rv-parametric-native';
import { applyOverlayToNode, applyOverlayByNodeId } from '../src/core/engine/rv-extras-overlay-store';
import { applyKinematicsSpec } from '../src/core/behavior-runtime';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { assetOpHeader } from '../src/core/editor/rv-asset-ops';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { inlinePickPort } from './fixtures/bake-fixture';
import type { RVViewer } from '../src/core/rv-viewer';
import { clearCadGlbCache } from '../src/core/import/rv-cad-glb-cache';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { readGlbJson } from '../src/core/engine/rv-binary-resources';
import { checkSavedNativeGeometry } from '../src/core/engine/rv-native-saved-geometry';
import { prepareNativeResult } from '../src/core/engine/rv-parametric-native';
import { disposeParametricTree } from '../src/core/engine/rv-parametric-resources';
import { getProblems, subscribeProblems } from '../src/core/hmi/problems-store';
import './helpers/native-cache-preload';

await Promise.all([
  import('../src/core/ops/rv-document-drafts'),
  import('../src/core/import/rv-glb-weld'),
  import('../src/core/engine/rv-bvh-build-port'),
  import('../src/core/editor/rv-parametric-share'),
  import('../src/core/engine/rv-override-refused-report'),
  import('../src/plugins/mcp-bridge/rv-mcp-macro'),
  import('../src/core/engine/rv-native-loaded-macro'),
]);

const cleanups: (() => void)[] = [];
let codes: string[] = [];
let serial = 0;
const codeFor = (name: string) => `function generate(v, parts, THREE, RV) { /* byte-${name}-${++serial} */ }`;
const runner: NativeRuleRunner = async input => {
  codes.push(input.code);
  const body = new Group(); body.name = 'Body';
  const geometry = new BoxGeometry(0.1, 0.05, 0.02), material = new MeshStandardMaterial();
  const plate = new Mesh(geometry, material); plate.name = 'Plate'; body.add(plate);
  return { ok: true, roots: [body], parts: new Map<string, Object3D>([['Body', body], ['Plate', plate]]), components: [], messages: [],
    ownedGeometries: [geometry], ownedMaterials: [material], ownedTextures: [], vertices: 24, uniqueVertices: 24, problems: [] };
};
beforeEach(async () => { codes = []; localStorage.removeItem(NATIVE_GRANTS_STORAGE_KEY); registerNativeRuleRunner(runner, 1); await clearCadGlbCache(); });
afterEach(() => { while (cleanups.length) cleanups.pop()!(); registerNativeRuleRunner(null); vi.restoreAllMocks(); });

async function openBytes(bytes: ArrayBuffer, authoring = false) {
  const openId = allocateDocumentOpenId(), scene = new Scene(), bakeRegistry = new BakeRegistry();
  const result = await loadGLB(`blob:byte-intake/${openId}`, scene, { data: bytes, documentOpenId: openId,
    bakeRegistry, bakePickPort: inlinePickPort(), loadKinematicsSidecar: false,
    ...(authoring ? { preserveHierarchy: true, preserveAuthoringHierarchy: true } : {}) });
  cleanups.push(() => {
    closeNativeOpening(openId); bakeRegistry.releaseAll(); result.bakedAsset?.dispose();
    if (!result.bakedAsset) disposeParametricTree(result.root);
    result.root.removeFromParent();
  });
  const viewer = { documentOpenId: openId, scene, bakeRegistry, registry: result.registry, currentModelRoot: result.root,
    signalStore: result.signalStore, transportManager: result.transportManager, runtime: null, simTime: 0, drives: [],
    currentModelUrl: '', currentModelScope: null, markRenderDirty() {}, markShadowsDirty() {}, emit() {},
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {}, rebuildIKPaths() {}, on: () => () => {}, getPlugin: () => undefined,
    selectionManager: { select() {} },
  } as unknown as RVViewer;
  const family = result.root.getObjectByName('Family')!;
  return { viewer, openId, scene, result, family };
}
function visibleGeometry(root: Object3D): boolean {
  let visible = false;
  root.traverse(n => { if ((n as Mesh).isMesh && n.visible && (n as Mesh).geometry.getAttribute('position')?.count) visible = true; });
  return visible;
}
async function assertUnanswered(openId: number, code: string) {
  expect(codes).toEqual([]);
  expect(nativeGrants.inspectOpening(openId).unanswered).toContain(await nativeConsentKey('Three', code));
}
async function runAllowed(openId: number, family: Object3D, code: string) {
  const before = await buildVariant(family, undefined, undefined, false, family, { documentOpenId: openId });
  expect(before).toMatchObject({ ok: false, error: { code: 'consent-required' } });
  expect(codes).toEqual([]);
  answerConsent(openId, 'session', [await nativeConsentKey('Three', code)]);
  expect(codes).toEqual([]); // Answering alone must not resume a calculation.
  const result = await buildVariant(family, undefined, undefined, false, family, { documentOpenId: openId });
  expect(result.ok).toBe(true); expect(codes).toEqual([code]);
  if (result.ok) result.dispose();
}

describe('native byte intake through actual GLBs', () => {
  it('keeps a missing Runtime absent in a legacy GLB and its macro without requesting a native grant', async () => {
    const code = 'function generate() { return { instances: [], nodes: [] }; }';
    const definition = nativeByteDefinition(code) as Partial<ReturnType<typeof nativeByteDefinition>>;
    delete definition.Runtime;
    const macro = nativeByteMacro('editor.parametricAccept', { address: '#byte-family', definition, expectedResultIds: {} });
    const w = await openBytes(nativeByteGlb(code, { macros: [macro], patch: json => {
      delete json.nodes[0].extras.realvirtual.ParametricComponent.Runtime;
    } }), true);
    expect(w.family.userData.realvirtual.ParametricComponent).not.toHaveProperty('Runtime');
    expect(w.result.root.userData.realvirtual.Macros[0].steps[0].args.definition).not.toHaveProperty('Runtime');
    expect(visibleGeometry(w.family)).toBe(true); expect(codes).toEqual([]);
    expect(nativeGrants.inspectOpening(w.openId).unanswered).toEqual([]);
  });

  it('main document: saved geometry is visible before the only allowed answer', async () => {
    const code = codeFor('main'), w = await openBytes(nativeByteGlb(code));
    expect(w.result.bakedAsset?.destructive).toBe(true);
    expect(visibleGeometry(w.result.root)).toBe(true);
    await assertUnanswered(w.openId, code); await runAllowed(w.openId, w.family, code);
  });

  it.each<NativeCarrier>(['nodes', 'meshes', 'primitives', 'scenes'])('%s extras reach intake before parser carriers can be discarded', async carrier => {
    const code = codeFor(carrier), w = await openBytes(nativeByteGlb(code, { carrier }), true);
    expect(visibleGeometry(w.result.root)).toBe(true); await assertUnanswered(w.openId, code);
    let family: Object3D | undefined;
    w.result.root.traverse(n => { if (n.userData.realvirtual?.ParametricComponent?.Code === code) family = n; });
    if (family) await runAllowed(w.openId, family, code);
    else {
      // GLTFLoader keeps primitive extras on BufferGeometry, which readFamily
      // cannot execute. It is nevertheless part of the byte intake inventory.
      expect(carrier).toBe('primitives');
      answerConsent(w.openId, 'session', [await nativeConsentKey('Three', code)]);
      expect(codes).toEqual([]);
    }
  });

  it('does not invent case aliases or use stored hash fields; collects nested/multiple families', async () => {
    const code = codeFor('nested'), ignored = codeFor('wrong-case');
    const w = await openBytes(nativeByteGlb(code, { patch: json => {
      json.nodes.push({ name: 'Nested', extras: { realvirtual: { ParametricComponent: nativeByteDefinition(`${code}nested`) } } });
      json.nodes[0].children.push(3);
      json.nodes[1].extras = { RealVirtual: { ParametricComponent: nativeByteDefinition(ignored) },
        realvirtual: { parametriccomponent: nativeByteDefinition(ignored) } };
    } }), true);
    expect(nativeGrants.inspectOpening(w.openId).unanswered.sort()).toEqual((await Promise.all([
      nativeConsentKey('Three', code), nativeConsentKey('Three', `${code}nested`),
    ])).sort());
    expect(codes).toEqual([]);
  });

  it.each(['Future', 'Gpu', null, 7])('unsupported Runtime %j is inventoried while its saved result remains data', async runtime => {
    const code = codeFor('invalid'), w = await openBytes(nativeByteGlb(code, { runtime }), true);
    expect(w.family.userData.realvirtual.ParametricComponent.Runtime).toBe(runtime);
    expect(getProblems()).toEqual(expect.arrayContaining([expect.objectContaining({
      code: 'parametric-runtime-unknown', nodePath: 'Family',
      detail: `Unknown runtime ${runtime} on "Family": the rule code is not run and the saved geometry is kept.`,
    })]));
    expect(visibleGeometry(w.result.root)).toBe(true); expect(codes).toEqual([]);
    expect(nativeGrants.inspectOpening(w.openId).unanswered).toContain(await nativeConsentKey(typeof runtime === 'string' ? runtime : JSON.stringify(runtime), code));
  });

  it('retires an unknown runtime on model replacement and successful family redefinition', async () => {
    const { nativeEditFixture } = await import('./helpers/native-edit-fixture');
    const { regenerateParametric } = await import('../src/core/editor/rv-parametric-regenerate');
    const code = codeFor('runtime-lifecycle');
    const w = await nativeEditFixture(nativeByteGlb(code, { runtime: 'Future' }));
    cleanups.push(() => w.dispose());
    const finding = () => getProblems().find(p => p.code === 'parametric-runtime-unknown');
    expect(finding()).toMatchObject({ nodePath: 'Family' });
    const futureKey = await nativeConsentKey('Future', code), threeKey = await nativeConsentKey('Three', code);
    expect(nativeGrants.inspectOpening(w.openId).unanswered).toContain(futureKey);
    expect(nativeGrants.inspectOpening(w.openId).unanswered).not.toContain(threeKey);
    await expect(w.doc.setFieldAwaited(w.path, 'ParametricComponent', 'Runtime', 'Three', 'Future'))
      .rejects.toMatchObject({ code: 'consent-required', openId: w.openId, keys: [threeKey] });
    expect(finding()).toMatchObject({ nodePath: 'Family' });
    expect(nativeGrants.inspectOpening(w.openId).requests).toEqual(expect.arrayContaining([
      expect.objectContaining({ openId: w.openId, keys: [threeKey] }),
    ]));
    expect(codes).toEqual([]);
    answerConsent(w.openId, 'session', [threeKey]);
    expect(codes).toEqual([]);
    await w.doc.setFieldAwaited(w.path, 'ParametricComponent', 'Runtime', 'Three', 'Future');
    expect(await regenerateParametric({ viewer: w.viewer, doc: w.doc }, w.path, undefined, { force: true }))
      .toMatchObject({ status: 'applied' });
    expect(finding()).toBeUndefined();
    await w.viewer.loadModel('unknown-runtime.glb', { data: nativeByteGlb(code, { runtime: 'Future' }),
      preserveHierarchy: true, preserveAuthoringHierarchy: true });
    await w.viewer.whenSceneReady();
    expect(finding()).toMatchObject({ nodePath: 'Family' });
    await w.viewer.loadModel('replacement.glb', { data: nativeByteGlb(codeFor('replacement')),
      preserveHierarchy: true, preserveAuthoringHierarchy: true });
    await w.viewer.whenSceneReady();
    expect(finding()).toBeUndefined();
  });

  it('saved native geometry crosses the same finite-geometry check before merge/bounds', async () => {
    const bytes = nativeByteGlb(codeFor('nonfinite')), view = new DataView(bytes);
    const firstPosition = 28 + view.getUint32(12, true);
    view.setFloat32(firstPosition, Infinity, true);
    await expect(openBytes(bytes)).rejects.toMatchObject({ code: 'parametric-native-nonfinite' });
    expect(codes).toEqual([]);
  });

  it('saved multi-primitive materials remain display data across merge, save and reload without running code', async () => {
    const bytes = nativeByteGlb(codeFor('saved-materials'), { patch: json => {
      json.materials = [{ name: 'Steel', pbrMetallicRoughness: { baseColorFactor: [.4, .5, .6, 1] } },
        { name: 'Plastic', pbrMetallicRoughness: { baseColorFactor: [.8, .2, .1, 1] } }];
      const primitive = json.meshes[0].primitives[0]; primitive.material = 0;
      json.meshes[0].primitives.push({ ...primitive, material: 1 });
    } });
    const w = await openBytes(bytes, true), mesh = w.family.getObjectByName('SavedMesh') as Mesh;
    expect(mesh.isMesh).toBe(true); expect(Array.isArray(mesh.material)).toBe(true);
    expect((mesh.material as MeshStandardMaterial[]).map(material => material.name)).toEqual(['Steel', 'Plastic']);
    expect(() => checkSavedNativeGeometry(w.result.root)).not.toThrow();
    // The runner's restriction is unchanged; deserialized display data gets no
    // execution permission from this representation exception.
    const executed = new Group(), resultMesh = new Mesh(mesh.geometry, mesh.material); resultMesh.name = 'SavedMesh'; executed.add(resultMesh);
    expect(() => prepareNativeResult(executed))
      .toThrow(expect.objectContaining({ code: 'parametric-native-unsupported', message: expect.stringContaining('material arrays') }));
    const saved = await exportAssetGlb(w.result.root, 'Asset');
    const json = readGlbJson(saved) as { meshes: { primitives: unknown[] }[] };
    expect(json.meshes.some(item => item.primitives.length === 2)).toBe(true);
    const reloaded = await parseGlbSubtree(saved); cleanups.push(() => disposeParametricTree(reloaded));
    const savedMesh = reloaded.getObjectByName('SavedMesh') as Mesh;
    expect((savedMesh.material as MeshStandardMaterial[]).map(material => material.name)).toEqual(['Steel', 'Plastic']);
    expect(() => checkSavedNativeGeometry(reloaded)).not.toThrow();
    expect(codes).toEqual([]); expect(nativeGrants.listGrants()).toEqual([]);
    savedMesh.geometry.setDrawRange(0, 1);
    expect(() => checkSavedNativeGeometry(reloaded)).toThrow(expect.objectContaining({ code: 'parametric-native-unsupported' }));
  });

  it('editor import and undo/redo retain unanswered byte keys', async () => {
    const w = await openBytes(nativeByteGlb(codeFor('host')), true), code = codeFor('editor-import');
    const doc = scratchAssetDocument(w.viewer); cleanups.push(() => doc.dispose());
    const path = await doc.importCad({ glb: nativeByteGlb(code), cadlink: {
      File: 'import.glb', Sha256: 'byte-import', Quality: 'standard', ImportScaleFactor: 1, ZIsUpVector: false,
    } });
    await assertUnanswered(w.openId, code); expect(visibleGeometry(w.viewer.registry!.getNode(path)!)).toBe(true);
    await doc.undo(); await doc.redo(); await assertUnanswered(w.openId, code);
    const imported = w.viewer.registry!.getNode(path)!;
    const family = imported.userData.realvirtual?.ParametricComponent ? imported : imported.getObjectByName('Family')!;
    await runAllowed(w.openId, family, code);
  });

  it.each([false, true])('placement with changed Values, warm base=%s, cannot inherit a main-model grant', async warm => {
    const parent = codeFor('parent'), code = codeFor('placement');
    const w = await openBytes(nativeByteGlb(parent));
    answerConsent(w.openId, 'session', [await nativeConsentKey('Three', parent)]);
    const url = URL.createObjectURL(new Blob([nativeByteGlb(code)]));
    const cache = new ModelCache(new GLTFLoader(), { documentOpenId: () => w.openId, pickPort: inlinePickPort,
      canRunParametricGenerator: parametricPlacementGate(w.viewer) });
    cleanups.push(() => { cache.dispose(); URL.revokeObjectURL(url); });
    if (warm) await cache.getOrLoadBaked(url);
    const asset = await cache.getOrLoadBaked(url, undefined, { parametric: [{ familyNodeId: 'byte-family', values: { W: 222 } }] });
    expect(visibleGeometry(asset.template)).toBe(true); await assertUnanswered(w.openId, code);
    answerConsent(w.openId, 'session', [await nativeConsentKey('Three', code)]);
    await cache.getOrLoadBaked(url, undefined, { parametric: [{ familyNodeId: 'byte-family', values: { W: 223 } }] });
    expect(codes).toEqual([code]);
  });

  it('scene import uses the common intake before persisting and placing provider bytes', async () => {
    const w = await openBytes(nativeByteGlb(codeFor('scene-host'))), code = codeFor('scene-import');
    const cache = new ModelCache(new GLTFLoader(), { documentOpenId: () => w.openId, pickPort: inlinePickPort,
      canRunParametricGenerator: parametricPlacementGate(w.viewer) });
    cleanups.push(() => cache.dispose());
    let drawn: Object3D | undefined;
    const planner = { async placeComponent(entry: { glbUrl: string }) {
      drawn = (await cache.getOrLoadBaked(entry.glbUrl)).template;
      return 'imported';
    } };
    const result = await importObject({ documentOpenId: w.openId, getPlugin: () => planner }, {
      kind: 'glb', bytes: nativeByteGlb(code), suggestedName: 'Imported',
    } as Parameters<typeof importObject>[1]);
    expect(result.placedIds).toEqual(['imported']); expect(visibleGeometry(drawn!)).toBe(true);
    await assertUnanswered(w.openId, code);
    const family = drawn!.getObjectByName('Family')!;
    await runAllowed(w.openId, family, code);
  });

  it('nested placement independently inventories child bytes through the actual instancer', async () => {
    const parent = codeFor('nested-parent'), child = codeFor('nested-child'), w = await openBytes(nativeByteGlb(parent));
    answerConsent(w.openId, 'session', [await nativeConsentKey('Three', parent)]);
    const childUrl = URL.createObjectURL(new Blob([nativeByteGlb(child)]));
    const outerBytes = nativeByteGlb(parent, { patch: json => {
      json.nodes.push({ name: 'NestedChild', extras: { realvirtual: { NodeId: 'nested-reference',
        AssetReference: { assetId: 'nested-child', path: childUrl } } } });
      json.nodes[0].children.push(3);
    } });
    const outerUrl = URL.createObjectURL(new Blob([outerBytes])), bakeRegistry = new BakeRegistry();
    const instancer = new PlacementInstancer({ bakeRegistry: () => bakeRegistry, documentOpenId: () => w.openId,
      pickPort: inlinePickPort, canRunParametricGenerator: parametricPlacementGate(w.viewer), isLive: () => true });
    cleanups.push(() => { instancer.dispose(); bakeRegistry.releaseAll(); URL.revokeObjectURL(childUrl); URL.revokeObjectURL(outerUrl); });
    const asset = await instancer.resolveBaked({ catalogId: 'nested-parent', glbUrl: outerUrl });
    const root = instancer.createRoot(asset); w.scene.add(root);
    instancer.materialize(root, asset, { id: 'nested-parent', label: 'Outer', catalogId: 'nested-parent' });
    instancer.sealLoad(); await instancer.whenMaterialized();
    expect(visibleGeometry(root)).toBe(true); await assertUnanswered(w.openId, child);
    const childTree = await instancer.modelCache.decodeFresh(childUrl);
    cleanups.push(() => disposeParametricTree(childTree));
    await runAllowed(w.openId, childTree.getObjectByName('Family')!, child);
  });

  it('a warm asset cache re-admits keys into the second opening', async () => {
    const code = codeFor('warm-opening'), first = await openBytes(nativeByteGlb(codeFor('first')));
    let receiver = first.openId;
    const cache = new ModelCache(new GLTFLoader(), { documentOpenId: () => receiver, pickPort: inlinePickPort });
    const url = URL.createObjectURL(new Blob([nativeByteGlb(code)]));
    cleanups.push(() => { cache.dispose(); URL.revokeObjectURL(url); });
    await cache.getOrLoadBaked(url); await assertUnanswered(first.openId, code);
    answerConsent(first.openId, 'session', [await nativeConsentKey('Three', code)]);
    const second = await openBytes(nativeByteGlb(codeFor('second'))); receiver = second.openId;
    const warm = await cache.getOrLoadBaked(url);
    expect(visibleGeometry(warm.template)).toBe(true); await assertUnanswered(second.openId, code);
    expect(nativeGrants.isGranted(second.openId, await nativeConsentKey('Three', code))).toBe(false);
  });

  it('bundled Uses child bytes are collected independently of the parent', async () => {
    const { bundleChildFamilies, familyUseFromGlb } = await import('../src/core/engine/rv-parametric-bundle');
    const parent = codeFor('uses-parent'), child = codeFor('uses-child'), childBytes = new Uint8Array(nativeByteGlb(child));
    const use = await familyUseFromGlb(childBytes, 'Child');
    const bytes = nativeByteGlb(parent, { patch: json => { json.nodes[0].extras.realvirtual.ParametricComponent.Uses = [use]; } });
    const bundle = bundleChildFamilies(new Uint8Array(bytes), () => childBytes);
    const w = await openBytes(new Uint8Array(bundle.glb).buffer, true);
    answerConsent(w.openId, 'session', [await nativeConsentKey('Three', parent)]);
    await assertUnanswered(w.openId, child);
    const tree = await parseGlbSubtree(new Uint8Array(childBytes).buffer);
    cleanups.push(() => disposeParametricTree(tree));
    const family = tree.getObjectByName('Family')!;
    const result = await buildVariant(family, undefined, undefined, false, family, { documentOpenId: w.openId });
    expect(result).toMatchObject({ ok: false, error: { code: 'consent-required' } }); expect(codes).toEqual([]);
    await runAllowed(w.openId, family, child);
  });

  it.each(['Code', 'Runtime', 'Accept'])('GLB macro %s arguments are byte definitions', async kind => {
    const code = codeFor(`macro-${kind}`), old = codeFor('macro-target');
    const macro = kind === 'Accept'
      ? nativeByteMacro('editor.parametricAccept', { address: '#byte-family', definition: nativeByteDefinition(code) })
      : nativeByteMacro('editor.setField', { path: 'Asset/Family', componentType: 'ParametricComponent',
        fieldName: kind, valueJson: JSON.stringify(kind === 'Code' ? code : 'Three') });
    const w = await openBytes(nativeByteGlb(kind === 'Runtime' ? code : old, { macros: [macro],
      ...(kind === 'Runtime' ? { runtime: 'Sandbox' } : {}) }), true);
    await assertUnanswered(w.openId, code);
    const { macroBookOf } = await import('../src/plugins/mcp-bridge/rv-mcp-macro');
    const { isLoadedNativeMacro } = await import('../src/core/engine/rv-native-loaded-macro');
    const book = macroBookOf({}, () => w.result.root.userData.realvirtual);
    expect(isLoadedNativeMacro(book.macros.get('loaded')!)).toBe(true);
  });

  it.each(['component.setFields', 'editor.addComponent', 'web_editor_parametric_define'])('GLB macro writer %s uses effective rule text', async command => {
    const old = codeFor('macro-target'), code = codeFor(command);
    const args = command === 'web_editor_parametric_define' ? { path: 'Asset/Family', paramsJson: '[]', code }
      : { path: 'Asset/Family', type: 'ParametricComponent',
        ...(command === 'component.setFields' ? { props: JSON.stringify({ Code: code }) }
          : { propsJson: JSON.stringify(nativeByteDefinition(code)) }) };
    const w = await openBytes(nativeByteGlb(old, { macros: [nativeByteMacro(command, args)] }), true);
    await assertUnanswered(w.openId, code);
  });

  it.each(['history', 'autosave'])('%s field-op replay collects the final tree as bytes', async source => {
    const old = codeFor(source), code = codeFor(`${source}-recovered`), w = await openBytes(nativeByteGlb(old), true);
    const doc = new RvDocument({ id: source, name: source, mode: 'scene', executor: new RvUnifiedExecutor(w.viewer, 'scene') });
    cleanups.push(() => doc.dispose());
    // JSON round trip is the persisted tail, applied after actual GLB loading.
    const ops = JSON.parse(JSON.stringify([{ ...assetOpHeader(), kind: 'setField', nodePath: 'Asset/Family',
      componentType: 'ParametricComponent', fieldName: 'Code', value: code, prev: old }]));
    if (source === 'autosave') {
      const { rootFrame, saveDocumentDraft, loadDocumentDraft, clearDocumentDraft } = await import('../src/core/ops/rv-document-drafts');
      const id = `byte-autosave-${serial}`, frame = rootFrame(null, id);
      await saveDocumentDraft({ frame, shell: { id, name: id, base: { kind: 'document', documentId: id, path: `${id}.glb`, name: id }, createdAt: Date.now() }, ops });
      const recovered = await loadDocumentDraft(frame);
      expect(recovered).not.toBeNull();
      await doc.replayOps(recovered!.ops);
      await clearDocumentDraft(frame);
    } else await doc.replayOps(ops);
    await assertUnanswered(w.openId, code);
    await runAllowed(w.openId, w.family, code);
  });

  it('legacy scene field history is restored separately from external overlay restrictions', async () => {
    const old = codeFor('scene'), code = codeFor('scene-history'), w = await openBytes(nativeByteGlb(old), true);
    const { replayNativeByteFields } = await import('../src/core/ops/rv-native-byte-replay');
    await replayNativeByteFields(w.viewer, [{ ...assetOpHeader(), kind: 'setField', nodePath: 'Asset/Family',
      componentType: 'ParametricComponent', fieldName: 'Code', value: code, prev: old }]);
    await assertUnanswered(w.openId, code); await runAllowed(w.openId, w.family, code);
  });

  it.each(['overlay-path', 'overlay-id', 'kin'])('%s cannot set rule fields or create a family', async entry => {
    const old = codeFor(entry), evil = codeFor('refused'), w = await openBytes(nativeByteGlb(old), true);
    const patch = { ParametricComponent: { Code: evil, Runtime: 'Future', Params: [], Materials: [], Uses: [], Values: { W: 42 } } };
    const apply = (node: Object3D) => {
      if (entry === 'overlay-path') applyOverlayToNode(node, 'target', { $schema: 'rv-extras-overlay/1.0', $source: 'bytes', nodes: { target: patch } });
      if (entry === 'overlay-id') applyOverlayByNodeId({ id: patch }, () => node);
      if (entry === 'kin') applyKinematicsSpec(node, { behaviors: [{ target: node, type: 'ParametricComponent', props: patch.ParametricComponent, overwrite: true }] });
    };
    apply(w.family);
    expect(w.family.userData.realvirtual.ParametricComponent).toMatchObject({ Code: old, Runtime: 'Three', Values: { W: 42 } });
    const noFamily = w.family.getObjectByName('SavedMesh')!; apply(noFamily);
    expect(noFamily.userData.realvirtual?.ParametricComponent).toBeUndefined(); expect(codes).toEqual([]);
    const reported = () => getProblems().some(p => p.code === 'override-parametric-field-refused');
    if (!reported()) await new Promise<void>(resolve => {
      const off = subscribeProblems(() => { if (reported()) { off(); resolve(); } });
    });
    expect(reported()).toBe(true);
  });

  it('session state belongs to one document opening; closing removes its requests', async () => {
    const code = codeFor('second-document'), first = await openBytes(nativeByteGlb(code), true);
    answerConsent(first.openId, 'session', [await nativeConsentKey('Three', code)]);
    const second = await openBytes(nativeByteGlb(code), true);
    expect(nativeGrants.isGranted(first.openId, await nativeConsentKey('Three', code))).toBe(true);
    expect(nativeGrants.isGranted(second.openId, await nativeConsentKey('Three', code))).toBe(false);
    await assertUnanswered(second.openId, code);
    closeNativeOpening(first.openId);
    expect(nativeGrants.isGranted(first.openId, await nativeConsentKey('Three', code))).toBe(false);
    expect(nativeGrants.inspectOpening(first.openId).requests).toEqual([]);
    await runAllowed(second.openId, second.family, code);
  });
});
