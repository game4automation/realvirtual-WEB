// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Op/writer integration for TWO occurrences. Single-socket/TCP/loading-write
 * proofs live in socket-empty-override-proof.test.ts. Live rebuilding is next stage. */
import { afterEach, describe, expect, it } from 'vitest';
import { RvDocument } from '../src/core/ops/rv-document';
import type { RvSceneOp, RvSetFieldOp } from '../src/core/ops/rv-unified-ops';
import { applyForward, applyInverse } from '../src/core/hmi/scene/rv-scene-executors';
import { bakeIntoGlb, makeRegistryBakeResolver } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import {
  OTHER_ADDRESS, OTHER_PATCH, SOCKET_ADDRESS, ROBOT_PLACEMENTS, TOOL_TCP_ID, twoSocketRobots,
} from './helpers/socket-save-fixture';
import { bootRealLoaderViewer, toArrayBuffer, type Booted } from './helpers/nested-placement-fixture';

let booted: Booted | null = null;
let doc: RvDocument | null = null;
afterEach(() => { doc?.dispose(); doc = null; booted?.h.dispose(); booted = null; });
const viewer = () => booted!.h.viewer;
const registry = () => viewer().registry!;
const cleanIndex = () => expect(registry().auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });

async function load(bytes: ArrayBuffer | Uint8Array) {
  booted?.h.dispose(); booted = await bootRealLoaderViewer();
  await viewer().loadModel('socket-persistence.glb', { data: toArrayBuffer(bytes).slice(0) });
  await viewer().whenSceneReady(); cleanIndex();
}
function history() {
  doc?.dispose();
  doc = new RvDocument({ id: 'socket-writer', name: 'Socket writer', mode: 'scene', executor: {
    applyForward: op => applyForward(op as RvSceneOp, { viewer: viewer() }),
    applyInverse: op => applyInverse(op as RvSceneOp, { viewer: viewer() }),
  } });
  return doc;
}
function setOverrides(id: string, value: unknown, prev: unknown): RvSetFieldOp {
  return { id: `set-${id}`, ts: 1, schemaV: 1, kind: 'setField',
    nodePath: registry().getPathForNode(registry().getNodeByAddress(id)!)!,
    componentType: 'AssetOverrides', fieldName: 'byAddress', value, prev };
}
async function save(base: ArrayBuffer | Uint8Array) {
  const edits = materialise([...doc!.ops]);
  expect(edits.placements).toEqual([]); expect(edits.nodeTransforms).toEqual([]);
  const result = await bakeIntoGlb(toArrayBuffer(base).slice(0), edits, makeRegistryBakeResolver(registry(), []), {
    expectedNames: registry().getGltfNodeNames(),
  });
  const nodes = parseGlbChunks(result.glb).json.nodes as Array<{
    translation?: number[];
    extras: { realvirtual: { NodeId: string; AssetOverrides: { byAddress: Record<string, unknown> } } };
  }>;
  expect(nodes).toHaveLength(2); // no baked tool content exported
  for (const [i, id] of ROBOT_PLACEMENTS.entries()) {
    const node = nodes.find(n => n.extras.realvirtual.NodeId === id)!;
    expect(node.translation ?? [0, 0, 0]).toEqual([i * 2, 0, 0]);
    const overrides = node.extras.realvirtual.AssetOverrides.byAddress;
    expect(overrides[OTHER_ADDRESS]).toEqual(OTHER_PATCH);
    expect(JSON.stringify(overrides)).not.toMatch(/trsByNodeId|byPath|translation|rotation|scale/);
  }
  return result.glb;
}
function tools(a: boolean, b: boolean) {
  const found = ROBOT_PLACEMENTS.map(id => registry().getNodeByAddress(TOOL_TCP_ID, `${id}/nid-socket`));
  expect(found.map(Boolean)).toEqual([a, b]);
  if (a && b) expect(found[0]).not.toBe(found[1]);
  cleanIndex();
}

describe('socket persistence through the document op log and writer', () => {
  it('round-trips attach/detach/undo/redo independently for two instances of the same robot', async () => {
    const { base, toolReference } = await twoSocketRobots();
    const original = new Uint8Array(base.slice(0));
    const foreign = { [OTHER_ADDRESS]: OTHER_PATCH };
    const filled = { ...foreign, [SOCKET_ADDRESS]: { AssetReference: toolReference } };
    const vacant = { ...foreign, [SOCKET_ADDRESS]: { AssetReference: {} } };
    await load(base); tools(false, false);
    const attach = history();
    for (const id of ROBOT_PLACEMENTS) { await attach.applyOp(setOverrides(id, filled, foreign)); cleanIndex(); }
    const attached = await save(base);
    await load(attached); tools(true, true);
    expect(new Uint8Array(base)).toEqual(original);

    const detach = history();
    await detach.applyOp(setOverrides(ROBOT_PLACEMENTS[0], vacant, filled)); cleanIndex();
    expect(detach.opCount).toBe(1);
    const detached = await save(attached);
    await load(detached); tools(false, true);
    const json = parseGlbChunks(detached).json.nodes as Array<{ extras: { realvirtual: {
      NodeId: string; AssetOverrides: { byAddress: Record<string, unknown> };
    } } }>;
    expect(json.find(n => n.extras.realvirtual.NodeId === ROBOT_PLACEMENTS[0])!
      .extras.realvirtual.AssetOverrides.byAddress).toEqual(vacant);

    await detach.undo(); cleanIndex();
    await load(await save(attached)); tools(true, true);
    await detach.redo(); cleanIndex();
    await load(await save(attached)); tools(false, true);
  });
});
