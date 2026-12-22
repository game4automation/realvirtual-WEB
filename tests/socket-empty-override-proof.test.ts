// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2308 proof, browser runner (npm test -- tests/socket-empty-override-proof.test.ts).
 * No unsetOverride or removal: attach/detach use the SAME existing setField on
 * the outer placement's AssetOverrides.byAddress. This tests a whole field value,
 * not a planner snapshot. The final documented-limitation test also exercises
 * the narrower routed patch, which must not be confused with field replacement.
 * Live undo/redo uses the production executor, without a test rematerializer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { setAssetOverrides, type ComponentPatch } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { RvDocument } from '../src/core/ops/rv-document';
import type { RvOp, RvSceneOp, RvSetFieldOp } from '../src/core/ops/rv-unified-ops';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { applyForward, applyInverse } from '../src/core/hmi/scene/rv-scene-executors';
import { bakeIntoGlb, makeRegistryBakeResolver } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { addressedRobotTree, TCP_ID as AUTHORED_TCP_ID } from './helpers/addressed-robot-fixture';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';
import { OTHER_PATCH } from './helpers/socket-save-fixture';
import {
  bootRealLoaderViewer, dataUrlOf, findByName, referenceNode, toArrayBuffer, type Booted,
} from './helpers/nested-placement-fixture';

const PLACEMENT_ID = 'plc-robot';
const SOCKET_ID = 'nid-socket';
const SOCKET_ADDRESS = `#${SOCKET_ID}`;
const TOOL_TCP_ID = 'nid-tool-tcp';
const OTHER_ADDRESS = '#nid-addressed-axis-1';
const CLEAN_INDEX = { unindexed: [], stale: [], wrong: [] };
type Overrides = Record<string, ComponentPatch>;

let booted: Booted | null = null;
let history: RvDocument | null = null;
let project: FakeDocumentProject | null = null;
afterEach(() => {
  history?.dispose(); history = null;
  booted?.h.dispose(); booted = null;
  project?.restore(); project = null;
  vi.restoreAllMocks();
  resetProblemsForTests();
});

function viewer() { return booted!.h.viewer; }
function registry() { return viewer().registry!; }
function socket(): Object3D { return registry().getNodeByAddress(SOCKET_ID, PLACEMENT_ID)!; }
function outer(): Object3D { return registry().getNodeByAddress(PLACEMENT_ID)!; }
function audit(label: string): void { expect(registry().auditIdIndex(), label).toEqual(CLEAN_INDEX); }
function noReferenceProblems(): void {
  expect(getProblems().filter(p => /orphan|placement|reference|socket|tcp/i.test(p.code))).toEqual([]);
}
function attached(): void {
  const tcp = registry().getNodeByAddress(TOOL_TCP_ID, `${PLACEMENT_ID}/${SOCKET_ID}`);
  expect(tcp, 'tool TCP materialised inside the socket occurrence').not.toBeNull();
  expect(findByName(socket(), 'Snap-ZP-robottcp')).toBe(tcp);
  expect(registry().isReferenceNode(socket())).toBe(true);
}
function empty(): void {
  expect(socket()).not.toBeNull();
  expect(socket().children).toHaveLength(0);
  expect(registry().getNodeByAddress(TOOL_TCP_ID, `${PLACEMENT_ID}/${SOCKET_ID}`)).toBeNull();
  expect(registry().isReferenceNode(socket())).toBe(false);
  noReferenceProblems();
}

async function load(bytes: ArrayBuffer | Uint8Array): Promise<void> {
  booted?.h.dispose();
  booted = await bootRealLoaderViewer();
  await viewer().loadModel('socket-proof.glb', { data: toArrayBuffer(bytes).slice(0) });
  await viewer().whenSceneReady();
}

function setField(node: Object3D, componentType: string, fieldName: string, value: unknown, prev: unknown): RvSetFieldOp {
  return {
    id: `proof-${componentType}-${fieldName}`, ts: 1, schemaV: 1, kind: 'setField',
    nodePath: registry().getPathForNode(node)!, componentType, fieldName, value, prev,
  };
}
function setOverrides(value: Overrides, prev: Overrides): RvSetFieldOp {
  return setField(outer(), 'AssetOverrides', 'byAddress', value, prev);
}
function installHistory(): RvDocument {
  history = new RvDocument({
    id: 'socket-empty-proof', name: 'Socket proof', mode: 'scene',
    executor: {
      applyForward: (op: RvOp) => applyForward(op as RvSceneOp, { viewer: viewer() }),
      applyInverse: (op: RvOp) => applyInverse(op as RvSceneOp, { viewer: viewer() }),
    },
  });
  return history;
}
async function save(bytes: ArrayBuffer | Uint8Array, ops: readonly RvOp[]): Promise<Uint8Array> {
  const result = await bakeIntoGlb(toArrayBuffer(bytes).slice(0), materialise([...ops]), makeRegistryBakeResolver(registry(), []), {
    expectedNames: registry().getGltfNodeNames(),
  });
  return result.glb;
}
function savedOverrides(bytes: ArrayBuffer | Uint8Array): Overrides {
  const nodes = parseGlbChunks(bytes).json.nodes as Array<{
    extras?: { realvirtual?: { NodeId?: string; AssetOverrides?: { byAddress: Overrides } } };
  }>;
  return nodes.find(n => n.extras?.realvirtual?.NodeId === PLACEMENT_ID)!.extras!.realvirtual!.AssetOverrides!.byAddress;
}

/** Same six-axis rig as the TCP-address tests, with a socket on A6 and no authored TCP. */
async function fixture(): Promise<{ base: ArrayBuffer; filled: Overrides; vacant: Overrides }> {
  const tree = addressedRobotTree();
  const ik = findByName(tree, 'Robot')!;
  delete ik.userData.realvirtual.RobotIK.TCP;
  const authoredTcp = findByName(tree, 'TCP')!;
  expect(authoredTcp.userData.realvirtual.NodeId).toBe(AUTHORED_TCP_ID);
  authoredTcp.removeFromParent();
  const flange = new Object3D(); flange.name = 'Flange';
  flange.userData.realvirtual = { AssetSocket: {} };
  setNodeId(flange, SOCKET_ID);
  findByName(tree, 'A6')!.add(flange);
  const tool = new Group(); tool.name = 'Gripper';
  tool.add(new Mesh(new BoxGeometry(.1, .1, .1), new MeshStandardMaterial()));
  const tcp = new Object3D(); tcp.name = 'Snap-ZP-robottcp'; tcp.position.z = .2;
  setNodeId(tcp, TOOL_TCP_ID); tool.add(tcp);
  const toolReference = { assetId: 'proof-tool', path: dataUrlOf(await objectToGlb(tool)) };
  const filled: Overrides = {
    [OTHER_ADDRESS]: OTHER_PATCH,
    [SOCKET_ADDRESS]: { AssetReference: toolReference },
  };
  const vacant: Overrides = { ...filled, [SOCKET_ADDRESS]: { AssetReference: {} } };
  const doc = new Group(); doc.name = 'Layout';
  const ref = referenceNode('Robot', PLACEMENT_ID, dataUrlOf(await objectToGlb(tree)), true, [0, 0, 0], 'proof-robot');
  setAssetOverrides(ref, { byAddress: { [OTHER_ADDRESS]: OTHER_PATCH } });
  doc.add(ref);
  return { base: await objectToGlb(doc), filled, vacant };
}

/** Persist attach through exactly the same setField path subsequently used for detach. */
async function savedAttachment() {
  const f = await fixture();
  await load(f.base);
  const bytes = await save(f.base, [setOverrides(f.filled, { [OTHER_ADDRESS]: OTHER_PATCH })]);
  await load(bytes);
  attached(); audit('saved attach');
  expect(savedOverrides(bytes)).toEqual(f.filled);
  return { ...f, bytes };
}

/** The same write surfaces guarded by file-untouched.test.ts, scoped to reload. */
function spyWrites() {
  const storage: Array<[string, string]> = [];
  const idb: string[] = [];
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    storage.push([key, value]); return setItem.call(this, key, value);
  });
  const removeItem = Storage.prototype.removeItem;
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key: string) {
    storage.push([key, '<removed>']); return removeItem.call(this, key);
  });
  if (typeof IDBObjectStore !== 'undefined') {
    for (const method of ['put', 'add', 'delete'] as const) {
      const original = IDBObjectStore.prototype[method] as (...args: unknown[]) => IDBRequest;
      vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
        idb.push(`${this.name}.${method}`); return original.apply(this, args);
      } as never);
    }
  }
  let handles = 0;
  const handle = (globalThis as { FileSystemFileHandle?: { prototype: { createWritable?: unknown } } }).FileSystemFileHandle;
  if (typeof handle?.prototype.createWritable === 'function') {
    vi.spyOn(handle.prototype as { createWritable(): unknown }, 'createWritable').mockImplementation(() => {
      handles++; throw new Error('loading must not write a file');
    });
  }
  return () => {
    expect(project!.writes).toEqual([]);
    expect(idb).toEqual([]); expect(handles).toBe(0);
    expect(storage.filter(([key, value]) => /layout|annotation|autosave/i.test(key)
      || /_rvNodeId|"NodeId"|componentAddress|#nid-|plc-robot/.test(value))).toEqual([]);
  };
}

describe('plan-2308 empty-valued saved socket override', () => {
  it('a: detach via the existing setField, save/reload: empty, silent, indexed, no writes on load', async () => {
    const f = await savedAttachment();
    const detached = await save(f.bytes, [setOverrides(f.vacant, f.filled)]);
    const untouched = detached.slice();
    project = installFakeDocumentProject({ files: { 'proof.glb': detached.slice() } });
    const assertNoWrites = spyWrites();
    await load(detached);
    empty(); audit('detached reload');
    assertNoWrites();
    expect(detached).toEqual(untouched);
    expect(project.files.get('proof.glb')).toEqual(untouched);
  });

  it('b: live detach, undo and redo through the production history rematerialise the socket', async () => {
    const f = await savedAttachment();
    const doc = installHistory();
    await doc.applyOp(setOverrides(f.vacant, f.filled));
    await viewer().whenSceneReady();
    // Soft checks let the wrapper see undo and redo even if live rebuilding is absent.
    expect.soft(findByName(socket(), 'Snap-ZP-robottcp'), 'detach must release live tool content').toBeNull();
    expect.soft(registry().isReferenceNode(socket()), 'detach must clear the effective reference').toBe(false);
    audit('live detach');
    expect(doc.opCount).toBe(1);
    await doc.undo(); await viewer().whenSceneReady();
    attached(); audit('live undo');
    await doc.redo(); await viewer().whenSceneReady();
    expect.soft(findByName(socket(), 'Snap-ZP-robottcp'), 'redo must release live tool content').toBeNull();
    expect.soft(registry().isReferenceNode(socket()), 'redo must clear the effective reference').toBe(false);
    audit('live redo'); noReferenceProblems();
  });

  it('b persistence: history forward/inverse/redo each save and reload the right materialisation', async () => {
    const f = await savedAttachment();
    const doc = installHistory();
    await doc.applyOp(setOverrides(f.vacant, f.filled));
    await load(await save(f.bytes, doc.ops)); empty(); audit('detach projection');
    await doc.undo();
    await load(await save(f.bytes, doc.ops)); attached(); audit('undo projection');
    await doc.redo();
    await load(await save(f.bytes, doc.ops)); empty(); audit('redo projection');
  });

  it('c: stores exactly AssetReference: {}, preserving every other override and the base bytes', async () => {
    const f = await savedAttachment();
    const before = f.bytes.slice();
    const detached = await save(f.bytes, [setOverrides(f.vacant, f.filled)]);
    const overrides = savedOverrides(detached);
    expect(overrides[SOCKET_ADDRESS]).toEqual({ AssetReference: {} });
    expect(overrides[SOCKET_ADDRESS].AssetReference).not.toHaveProperty('assetId');
    expect(overrides[SOCKET_ADDRESS].AssetReference).not.toHaveProperty('path');
    expect(overrides).toEqual(f.vacant);
    expect(overrides[OTHER_ADDRESS]).toEqual(OTHER_PATCH);
    expect(f.bytes).toEqual(before);
    expect(JSON.stringify(overrides)).not.toMatch(/trsByNodeId|byPath|translation|rotation|scale/);
    const reopened = await save(detached, []);
    expect(savedOverrides(reopened)).toEqual(overrides);
  });

  it('documented limitation: an empty routed component patch retains saved fields; detach uses the outer value', async () => {
    const f = await savedAttachment();
    const edits = materialise([]);
    // Lower-layer diagnostic ONLY: setField requires a fieldName and cannot
    // produce this component replacement. Do not invent an op or replace the
    // whole owner record here to make the routed writer pass.
    edits.overlay.nodes[registry().getPathForNode(socket())!] = { AssetReference: {} };
    const result = await bakeIntoGlb(toArrayBuffer(f.bytes), edits, makeRegistryBakeResolver(registry(), []), {
      expectedNames: registry().getGltfNodeNames(),
    });
    const overrides = savedOverrides(result.glb);
    // Known gap (F5): routed merge-patching is not component replacement.
    expect(overrides[SOCKET_ADDRESS]).toEqual(f.filled[SOCKET_ADDRESS]);
    expect(overrides[OTHER_ADDRESS]).toEqual(OTHER_PATCH);
    await load(result.glb);
    attached();
    audit('routed detach reload'); noReferenceProblems();
  });
});
