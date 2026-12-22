// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2305 B3: acknowledged rig writes are atomic, including the extras stamp. */
import { afterEach, describe, expect, it } from 'vitest';
import { Group } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { RvDocument } from '../src/core/ops/rv-document';
import type { RvOp } from '../src/core/ops/rv-unified-ops';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';

const fields = { WristType: 'NonSpherical', c1: 10, c2: 20, c3: 30 };
const documents: RvDocument[] = [];

afterEach(() => {
  setActiveEditTarget(null);
  for (const doc of documents.splice(0)) doc.dispose();
});

function fixture(previous?: Record<string, unknown>, rejectAt?: number, noExtras = false, realRobot = false) {
  const root = new Group();
  root.name = 'Any display name';
  const rootPath = 'RegisteredRoot';
  if (!noExtras) root.userData.realvirtual = {
    unrelated: { value: 'keep' }, ...(previous ? { RobotIK: { ...previous } } : {}),
  };
  const originalExtras = root.userData.realvirtual;
  const before = structuredClone(root.userData);
  const registry = new NodeRegistry();
  registry.registerNode(rootPath, root);
  const documentRoot = new Group();
  documentRoot.add(root);
  registry.registerDocument(documentRoot);
  registry.setGltfNodeIndices(new Map([[root, 0]]), [root.name]);
  const live = (realRobot ? Object.assign(new RVRobotIK(root), previous) : { node: root, ...(previous ?? {}) }) as unknown as Record<string, unknown>;
  if (previous) registry.register('RobotIK', rootPath, live);
  const stored = new Map(Object.entries(previous ?? {}));
  let calls = 0;
  let transactions = 0;
  let detachedCalls = 0;
  let id = 0;

  // The target is fake; history and rollback use the real document contract.
  const apply = async (op: RvOp, inverse: boolean): Promise<void> => {
    if (op.kind === 'composite') {
      const ops = inverse ? [...op.ops].reverse() : op.ops;
      for (const child of ops) await apply(child, inverse);
      return;
    }
    if (op.kind !== 'setField') throw new Error(`Unexpected op: ${op.kind}`);
    const value = inverse ? op.prev : op.value;
    const rv = (root.userData.realvirtual ??= {});
    const rig = (rv.RobotIK ??= {});
    if (value === undefined) {
      stored.delete(op.fieldName);
      delete rig[op.fieldName];
      delete live[op.fieldName];
    } else {
      stored.set(op.fieldName, value);
      rig[op.fieldName] = value;
      live[op.fieldName] = value;
    }
  };
  const doc = new RvDocument({
    id: 'rig-document', name: 'Rig', mode: 'asset',
    executor: { applyForward: (op) => apply(op, false), applyInverse: (op) => apply(op, true) },
  });
  documents.push(doc);
  const target: EditTarget = {
    available: true,
    persistsTo: 'scene',
    setField() { detachedCalls++; },
    unsetField() { throw new Error('Unexpected unsetField'); },
    async setFieldAsync(nodePath, componentType, fieldName, value, prev) {
      calls++;
      // An asynchronous refusal must reach the transaction before it commits.
      await Promise.resolve();
      if (calls === rejectAt) {
        live[fieldName] = value;
        throw new Error('third field refused');
      }
      await doc.applyOp({
        id: `rig_${++id}`, ts: id, schemaV: 1, kind: 'setField',
        nodePath, componentType, fieldName, value, prev,
      });
    },
    async withTransaction(label, fn) {
      transactions++;
      await doc.withTransaction(label, fn);
    },
  };
  setActiveEditTarget(target);
  const viewer = { registry, markRenderDirty() {} } as unknown as RVViewer;
  const tools = new McpRobotTools(() => viewer);
  // Keep the production helper private: this test isolates the write half of rigging.
  const writer = tools as unknown as {
    writeRigFields(path: string, values: Record<string, unknown>): Promise<{ ok: true } | { error: string }>;
  };
  return {
    root, rootPath, registry, live, stored, doc, target, before, originalExtras,
    write: (path = rootPath, values: Record<string, unknown> = fields) => writer.writeRigFields(path, values),
    counts: () => ({ calls, transactions, detachedCalls }),
  };
}

describe('plan-2305 B3 — rig write transaction', () => {
  it.each([undefined, 'Flange'] as const)('restores a real RVRobotIK accessor from extras (%s) after refusal', source => {
    const previous = { WristType: 'Spherical', ...(source ? { TcpOrientationSource: source } : {}) };
    const f = fixture(previous, 2, false, true);
    expect(Object.hasOwn(f.live, 'TcpOrientationSource')).toBe(false);
    return f.write(f.rootPath, { TcpOrientationSource: 'TcpNode', WristType: 'NonSpherical' }).then(result => {
      expect(result).toHaveProperty('error');
      expect(f.live.TcpOrientationSource).toBe('Flange');
      expect(f.live.WristType).toBe('Spherical');
      expect(f.root.userData).toEqual(f.before);
      expect(f.doc.opCount).toBe(0);
      expect(f.doc.canUndo()).toBe(false);
    });
  });

  it('rolls back every field and restores existing extras and live values when field 3 rejects', async () => {
    const previous = { WristType: 'Spherical', c1: 1, c2: 2 };
    const f = fixture(previous, 3);
    expect(await f.write()).toEqual({ error: 'The rig could not be persisted: third field refused' });
    expect(Object.fromEntries(f.stored)).toEqual(previous);
    expect(f.root.userData).toEqual(f.before);
    expect(f.root.userData.realvirtual).toBe(f.originalExtras);
    expect(f.live).toEqual({ node: f.root, ...previous });
    expect(f.doc.opCount).toBe(0);
    expect(f.doc.canUndo()).toBe(false);
    expect(f.counts()).toEqual({ calls: 3, transactions: 1, detachedCalls: 0 });
  });

  for (const noExtras of [false, true]) {
    it(`removes the optimistic RobotIK after rejection when absent before (no extras: ${noExtras})`, async () => {
      const f = fixture(undefined, 3, noExtras);
      expect(await f.write()).toHaveProperty('error');
      expect(f.stored.size).toBe(0);
      expect(f.root.userData).toEqual(f.before);
      expect(f.root.userData.realvirtual?.RobotIK).toBeUndefined();
      expect(f.doc.opCount).toBe(0);
      expect(f.counts()).toEqual({ calls: 3, transactions: 1, detachedCalls: 0 });
    });
  }

  it('awaits all fields and records one transaction, with previous values for undo and redo', async () => {
    const previous = { WristType: 'Spherical', c1: 1, c2: 2 };
    const f = fixture(previous);
    expect(await f.write()).toEqual({ ok: true });
    expect(Object.fromEntries(f.stored)).toEqual(fields);
    expect(f.root.userData.realvirtual.RobotIK).toEqual(fields);
    expect(f.live).toEqual({ node: f.root, ...fields });
    expect(f.counts()).toEqual({ calls: 4, transactions: 1, detachedCalls: 0 });
    expect(f.doc.opCount).toBe(1);
    expect(f.doc.ops[0].kind).toBe('composite');
    if (f.doc.ops[0].kind === 'composite') expect(f.doc.ops[0].ops).toHaveLength(4);
    await f.doc.undo();
    expect(Object.fromEntries(f.stored)).toEqual(previous);
    expect(f.root.userData.realvirtual.RobotIK).toEqual(previous);
    expect(f.live).toEqual({ node: f.root, ...previous });
    expect(f.doc.canUndo()).toBe(false);
    await f.doc.redo();
    expect(Object.fromEntries(f.stored)).toEqual(fields);
    expect(f.root.userData.realvirtual.RobotIK).toEqual(fields);
  });

  it('undoes and redoes a prefilled home with the rig fields', async () => {
    const f = fixture({ HomeJoints: [] });
    const HomeJoints = [0, 0, 0, 0, 0, 0];
    expect(await f.write(f.rootPath, { ...fields, HomeJoints })).toEqual({ ok: true });
    expect(f.doc.opCount).toBe(1);
    expect(f.stored.get('HomeJoints')).toEqual(HomeJoints);
    await f.doc.undo();
    expect(Object.fromEntries(f.stored)).toEqual({ HomeJoints: [] });
    await f.doc.redo();
    expect(Object.fromEntries(f.stored)).toEqual({ ...fields, HomeJoints });
  });

  it('refuses a node without a bake location before stamping or opening a transaction', async () => {
    const f = fixture();
    const runtimeNode = new Group();
    f.root.add(runtimeNode);
    f.registry.registerNode('RegisteredRoot/RuntimeOnly', runtimeNode);
    expect(await f.write('RegisteredRoot/RuntimeOnly')).toEqual({
      error: 'The rig cannot be persisted at "RegisteredRoot/RuntimeOnly" (no bake location).',
    });
    expect(runtimeNode.userData).toEqual({});
    expect(f.root.userData).toEqual(f.before);
    expect(f.doc.opCount).toBe(0);
    expect(f.counts()).toEqual({ calls: 0, transactions: 0, detachedCalls: 0 });
  });

  it('refuses a target without setFieldAsync without stamping extras or using setField', async () => {
    const f = fixture();
    delete f.target.setFieldAsync;
    expect(await f.write()).toEqual({ error: 'The rig requires an edit target that acknowledges each field write (setFieldAsync).' });
    expect(f.root.userData).toEqual(f.before);
    expect(f.doc.opCount).toBe(0);
    expect(f.counts()).toEqual({ calls: 0, transactions: 0, detachedCalls: 0 });
  });
});
