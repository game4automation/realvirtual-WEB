// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, type Object3D } from 'three';
import { createTestViewer } from './create-test-viewer';
import { scratchAssetDocument } from './scratch-asset-document';
import { nativeByteDefinition } from './native-byte-glb';
import { makeDraftScene } from '../../src/core/hmi/scene/rv-scene-types';
import { setActiveAssetContext } from '../../src/core/editor/active-asset-store';
import { assetOpHeader } from '../../src/core/editor/rv-asset-ops';
import { buildVariant } from '../../src/core/engine/rv-parametric-family';
import { registerNativeRuleRunner, type NativeRuleRunner } from '../../src/core/engine/rv-parametric-native';
import { commandRegistry } from '../../src/core/hmi/rv-command-registry';
import { macroRecorder } from '../../src/plugins/mcp-bridge/rv-mcp-macro';
import './native-viewer-preload';

export async function nativeEditFixture(bytes?: ArrayBuffer) {
  const handle = await createTestViewer('webgl', { desRunner: false }), viewer = handle.viewer;
  viewer.setSimulationPaused('native-edit-test', true);
  try {
    if (bytes) await viewer.loadModel('native-edit.glb', { data: bytes, preserveHierarchy: true, preserveAuthoringHierarchy: true });
    else await viewer.loadScene(makeDraftScene({ kind: 'empty' }, 'New native model'));
    await viewer.whenSceneReady();
  } catch (error) {
    handle.dispose();
    throw error;
  }
  vi.spyOn(viewer.modes, 'activeMode', 'get').mockReturnValue('editor');
  const doc = scratchAssetDocument(viewer, 'Native edit');
  setActiveAssetContext({ viewer, doc });
  let family = viewer.currentModelRoot!.getObjectByName('Family');
  if (!family) {
    const path = await doc.createEmptyNode(null, 'Family');
    family = viewer.registry!.getNode(path)!;
    await doc.applyOp({ ...assetOpHeader(), kind: 'addComponent', nodePath: path,
      componentType: 'ParametricComponent', fields: nativeByteDefinition('initial direct code') });
  }
  const path = viewer.registry!.getPathForNode(family)!, codes: string[] = [];
  const runner: NativeRuleRunner = async input => {
    codes.push(input.code);
    const body = new Group(); body.name = 'Body';
    const geometry = new BoxGeometry(.1, .05, .02), material = new MeshStandardMaterial();
    const plate = new Mesh(geometry, material); plate.name = 'Plate'; body.add(plate);
    return { ok: true, roots: [body], parts: new Map<string, Object3D>([['Body', body], ['Plate', plate]]), components: [], messages: [],
      ownedGeometries: [geometry], ownedMaterials: [material], ownedTextures: [], vertices: 24, uniqueVertices: 24, problems: [] };
  };
  registerNativeRuleRunner(runner, 1);
  const build = async () => {
    const currentFamily = viewer.registry!.getNode(path)!;
    const result = await buildVariant(currentFamily, undefined, undefined, false, currentFamily, { documentOpenId: viewer.documentOpenId });
    if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
    result.dispose();
  };
  const write = async (code: string, source?: 'loaded-macro') => {
    const currentFamily = viewer.registry!.getNode(path)!;
    await doc.setFieldAwaited(path, 'ParametricComponent', 'Code', code, currentFamily.userData.realvirtual?.ParametricComponent?.Code,
      { nativeCodeSource: source });
    await build();
    return { code };
  };
  const command = 'native.test.write';
  const impl = { enabled: () => true as const, resolveArgs: (_ctx: unknown, args: { code: string }) => ({ ...args }),
    run: (ctx: { nativeCodeSource?: 'loaded-macro' }, args: { code: string }) => write(args.code, ctx.nativeCodeSource) };
  const unregister = commandRegistry.register({ id: command, label: 'Native edit test', scope: 'none', available: true,
    unavailableReason: 'Unavailable', readOnly: false, macro: true, undoLabel: 'Native code', argsSchema: { code: 'string' },
    eagerImpl: impl, impl: async () => impl });
  commandRegistry.attachViewer(viewer);
  let disposed = false;
  return { viewer, doc, family, path, codes, build, write, command, openId: viewer.documentOpenId,
    installRunner() { registerNativeRuleRunner(runner, 1); },
    dispose() { if (disposed) return; disposed = true;
      macroRecorder.stop(); unregister(); commandRegistry.attachViewer(undefined); setActiveAssetContext(null);
      doc.dispose(); handle.dispose(); registerNativeRuleRunner(null); } };
}
