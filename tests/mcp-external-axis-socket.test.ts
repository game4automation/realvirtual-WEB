// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Browser integration through the real family, socket placement, destructive bake and MCP door. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Mesh, Object3D } from 'three';
import { getActiveAssetContext, setActiveAssetContext } from '../src/core/editor/active-asset-store';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { RV_BAKE_CHUNK_KEY } from '../src/core/engine/rv-bake-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { resetCodeConsent } from '../src/core/project/rv-code-consent';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { McpCommandTools, runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { SET_EXTERNAL_AXIS as SET } from '../src/plugins/mcp-bridge/rv-mcp-external-axis-commands';
import { ensureIkCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { disposePortFixture } from './helpers/parametric-port-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { AXIS, mountId, movingCarriageFixture, type MovingCarriageFixture } from './helpers/moving-carriage-fixture';

let w: MovingCarriageFixture | null = null;
let assetDoc: AssetDocument | null = null;
afterEach(() => {
  setActiveAssetContext(null); assetDoc?.dispose(); assetDoc = null; w?.dispose(); w = null;
  resetExternalAxisLinks(); resetCodeConsent(); resetProblemsForTests(); vi.restoreAllMocks();
});

async function boot(externalAxes = true, carriedRoot = false) {
  ensureIkCommandsRegistered();
  const tree = addressedRobotTree(), robot = tree.children[0];
  robot.remove(robot.getObjectByName('ExistingPath')!);
  const mate = new Object3D(); mate.name = 'Snap-ZP-robotmount'; setNodeId(mate, 'fixture-ik-mate');
  const root = carriedRoot ? robot : tree; root.add(mate);
  let bytes: ArrayBuffer;
  try { bytes = await objectToGlb(root); }
  finally { disposePortFixture(tree); }
  w = await movingCarriageFixture(false, bytes, externalAxes);
  expect(await w.attach(1)).toMatchObject({ ok: true });
  expect(w.viewer.registry!.getAll('RobotIK')).toHaveLength(1);
  let chunks = 0;
  w.socket(1).traverse(node => {
    if (node instanceof Mesh) { expect(node.userData[RV_BAKE_CHUNK_KEY]).toBe(true); chunks++; }
  });
  expect(chunks).toBeGreaterThan(0);
  return w;
}

function args(f: MovingCarriageFixture, mount?: boolean, carriage = 1) {
  const registry = f.viewer.registry!, robot = registry.getAll<RVRobotIK>('RobotIK')[0].instance;
  return { robot: registry.getAddressForNode(robot.node)!, drive: registry.getAddressForNode(f.driveNode(carriage))!,
    ...(mount === undefined ? {} : { mount }) };
}
function axisValue(f: MovingCarriageFixture) {
  return { address: f.viewer.registry!.getAddressForNode(f.driveNode(1)),
    drive: f.viewer.registry!.getPathForNode(f.driveNode(1)), role: 'RobotBase' };
}
function snapshot(f: MovingCarriageFixture) {
  const nodes: unknown[] = [];
  f.viewer.currentModelRoot!.traverse(node => nodes.push({ uuid: node.uuid, parent: node.parent?.uuid,
    position: node.position.toArray(), rotation: node.quaternion.toArray(), scale: node.scale.toArray(),
    extras: structuredClone(node.userData.realvirtual ?? {}) }));
  return { nodes, history: f.store.document.captureHistory(), changeSeq: f.store.document.changeSeq };
}
const execute = (f: MovingCarriageFixture, a: Record<string, unknown>) =>
  new McpCommandTools(() => f.viewer).webExecute(SET, JSON.stringify(a)).then(JSON.parse);

describe('ik.robot.setExternalAxis for socket content (node-identity 9/14)', () => {
  it.each([undefined, false, true])('names the generated family axis without ops or undo steps (mount=%s)', async mount => {
    const f = await boot(), before = snapshot(f), ensure = vi.spyOn(f.viewer.features, 'ensure');
    assetDoc = scratchAssetDocument(f.viewer, 'Socket axis');
    setActiveAssetContext({ viewer: f.viewer, doc: assetDoc });
    vi.spyOn(f.viewer.modes, 'activeMode', 'get').mockReturnValue('editor');
    const assetHistory = assetDoc.document.captureHistory();
    expect(await execute(f, args(f, mount))).toMatchObject({ ok: true, status: 'noop',
      value: { ok: true, applied: [], externalAxis: axisValue(f) } });
    expect(snapshot(f)).toEqual(before); expect(ensure).not.toHaveBeenCalled();
    expect(assetDoc.document.captureHistory()).toEqual(assetHistory);
    setActiveAssetContext(null);
    vi.restoreAllMocks();
    expect(f.store.document.opCount).toBe(1);
    await f.store.undo();
    expect(f.viewer.registry!.getAll('RobotIK')).toHaveLength(0);
    expect(f.store.document.canUndo()).toBe(false);
    await f.store.redo(); expect(f.viewer.registry!.getAll('RobotIK')).toHaveLength(1);
  });

  it.each([false, true])('answers noop without an asset document or any observed document (mount=%s)', async mount => {
    const f = await boot(), before = snapshot(f), a = args(f, mount);
    setActiveAssetContext(null); expect(getActiveAssetContext()).toBeNull();
    expect(await execute(f, a)).toMatchObject({ ok: true, status: 'noop', value: { externalAxis: axisValue(f) } });
    const store = getSceneStore(); setSceneStore(null!);
    try {
      expect(await execute(f, a)).toMatchObject({ ok: true, status: 'noop', value: { externalAxis: axisValue(f) } });
    } finally { setSceneStore(store!); }
    expect(snapshot(f)).toEqual(before);
  });

  it('recognises RobotIK carried onto the socket root by the bake', async () => {
    const f = await boot(true, true);
    expect(f.viewer.registry!.getAll<RVRobotIK>('RobotIK')[0].instance.node).toBe(f.socket(1));
    const before = snapshot(f);
    expect(await execute(f, args(f, true))).toMatchObject({ ok: true, status: 'noop', value: { externalAxis: axisValue(f) } });
    expect(snapshot(f)).toEqual(before);
  });

  it.each([false, true])('refuses a differing drive and names the existing generated axis (mount=%s)', async mount => {
    const f = await boot(), before = snapshot(f), axis = axisValue(f);
    const result = await execute(f, args(f, mount, 2));
    expect(result).toMatchObject({ ok: false, status: 'failed', kind: 'refused',
      details: { code: 'robot-already-has-external-axis' } });
    expect(result.error).toContain(axis.address); expect(result.error).toContain(axis.drive);
    expect(snapshot(f)).toEqual(before);
  });

  it.each([false, true])('refuses a socket without a referencing axis with the authoring hint (mount=%s)', async mount => {
    const f = await boot(false), before = snapshot(f);
    expect(f.viewer.registry!.getAll('ExternalAxis')).toHaveLength(0);
    expect(await execute(f, args(f, mount))).toMatchObject({ ok: false, status: 'failed', kind: 'refused',
      details: { code: 'placed-content' }, error: expect.stringContaining(
        'Create the axis in the family (rule part) or in the asset editor; an ExternalAxis is not an override of placed content (node-identity 9/14).') });
    expect(snapshot(f)).toEqual(before);
  });

  it('keeps argument validation identical for UI and MCP and the CONNECT class edit', async () => {
    const f = await boot(), before = snapshot(f), a = args(f, true, 2);
    const enabled = commandRegistry.enabled(SET, a, f.viewer);
    expect(enabled).toMatchObject({ kind: 'refused', details: { code: 'robot-already-has-external-axis' } });
    const ui = await commandRegistry.execute(SET, a, { viewer: f.viewer, origin: 'ui' });
    const mcp = await commandRegistry.execute(SET, a, { viewer: f.viewer, origin: 'mcp' });
    expect(ui).toEqual(mcp); expect(ui).toMatchObject({ ok: false, kind: 'refused', reason: enabled === true ? '' : enabled.reason });
    expect(commandClassOf(commandRegistry.get(SET)!)).toBe('edit');
    expect(snapshot(f)).toEqual(before);
  });

  it('classifies the no-document value as noop for macro/replay without a document observation', async () => {
    const f = await boot(), before = snapshot(f);
    const step = await runCommandStep({ command: SET, args: args(f), viewer: f.viewer, doc: null, record: false });
    expect(step).toMatchObject({ result: { ok: true, value: { applied: [], externalAxis: axisValue(f) } },
      outcome: { status: 'noop' }, recorded: false });
    expect(snapshot(f)).toEqual(before);
    expect(f.viewer.registry!.getNodeByAddress('nid-addressed-robot', `${AXIS}/${mountId(1)}`)).toBeTruthy();
  });
});
