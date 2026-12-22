// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { getCapabilities, getFieldDescriptor, getSchemaDefaults } from '../src/core/engine/rv-component-registry';

vi.hoisted(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']); });

it('claims a TCP snap without a mesh boundary and declares the socket reference', () => {
  expect(getCapabilities('ToolTcp')).toMatchObject({ authorable: true, claimsNode: true, pick: 'none', bake: 'merge' });
  expect(getSchemaDefaults('ToolTcp')).toMatchObject({ Name: '', Default: false });
  expect(getFieldDescriptor('AssetSocket', 'ActiveTcp')).toMatchObject({ type: 'componentRef', refType: 'ToolTcp', bakeTarget: 'merge' });
});

it('sets one default and clears its sibling in one document transaction', async () => {
  const { Group } = await import('three');
  const { setDefaultTcp } = await import('../src/core/hmi/socket-replace-command');
  const { setActiveEditTarget } = await import('../src/core/hmi/rv-edit-target');
  const a = new Group(), b = new Group();
  a.name = 'Snap-ZP-robottcp';
  b.name = 'Snap-ZP-robottcp';
  a.userData.realvirtual = { ToolTcp: { Default: true } };
  b.userData.realvirtual = { ToolTcp: { Default: false } };
  const registry = {
    getNode: (path: string) => path === 'B' ? b : a,
    docOccurrenceOf: () => '',
    forEachNode: (visit: (path: string, node: typeof a) => void) => { visit('A', a); visit('B', b); },
  };
  const { RvDocument } = await import('../src/core/ops/rv-document');
  type Op = import('../src/core/ops/rv-unified-ops').RvOp;
  function apply(op: Op, undo: boolean): void {
    if (op.kind === 'composite') {
      for (const child of undo ? [...op.ops].reverse() : op.ops) apply(child, undo);
    } else if (op.kind === 'setField') {
      registry.getNode(op.nodePath).userData.realvirtual.ToolTcp.Default = undo ? op.prev : op.value;
    }
  }
  const doc = new RvDocument({ id: 'tool', name: 'Tool', mode: 'scene', executor: {
    applyForward: async op => apply(op, false), applyInverse: async op => apply(op, true),
  } });
  const defaults = () => [a, b].map(node => node.userData.realvirtual.ToolTcp.Default);
  const ops: unknown[][] = [];
  const withTransaction = vi.fn(async (label: string, run: () => Promise<void>) => { await doc.withTransaction(label, run); });
  const target = { available: true, persistsTo: 'asset' as const, documentKey: {},
    withTransaction, setField: vi.fn(), unsetField: vi.fn(),
    setFieldAsync: async (...args: unknown[]) => { ops.push(args);
      const [nodePath, componentType, fieldName, value, prev] = args;
      await doc.applyOp({ id: 'tip-' + ops.length, ts: ops.length, schemaV: 1, kind: 'setField',
        nodePath, componentType, fieldName, value, prev } as Op); } };
  setActiveEditTarget(target);
  try {
    const ctx = { viewer: { registry } } as unknown as Parameters<typeof setDefaultTcp.run>[0];
    await setDefaultTcp.run(ctx, { path: 'B', value: true });
    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(ops).toEqual([['A', 'ToolTcp', 'Default', false, true], ['B', 'ToolTcp', 'Default', true, false]]);
    expect(doc.ops).toHaveLength(1);
    expect(defaults()).toEqual([false, true]);
    await doc.undo();
    expect(defaults()).toEqual([true, false]);
    await doc.redo();
    expect(defaults()).toEqual([false, true]);
  } finally { setActiveEditTarget(null); doc.dispose(); }
}, 30_000); // The cold dynamic import of the command graph can exceed the default 5 s on a slower host.

// fix-2 #7: Default is unique per tool. A document holding two tools (each with its own
// robotflange mount face) keeps the other tool's Default untouched.
it('clears Default only within the same tool root when one document holds two tools', async () => {
  const { Group } = await import('three');
  const { setDefaultTcp } = await import('../src/core/hmi/socket-replace-command');
  const { setActiveEditTarget } = await import('../src/core/hmi/rv-edit-target');
  const root = new Group();
  const nodes = new Map<string, InstanceType<typeof Group>>();
  const add = (parent: InstanceType<typeof Group>, path: string, name: string, tcp?: boolean) => {
    const node = new Group(); node.name = name; parent.add(node); nodes.set(path, node);
    node.userData.realvirtual = tcp === undefined ? {} : { ToolTcp: { Name: path, Default: tcp } };
    return node;
  };
  for (const tool of ['A', 'B']) {
    const body = add(root, tool, tool);
    add(body, tool + '/mount', 'Snap-ZP-robotflange');
    add(body, tool + '/1', 'Snap-ZP-robottcp', true);
    add(body, tool + '/2', 'Snap-ZP-robottcp', false);
  }
  const registry = {
    getNode: (path: string) => nodes.get(path),
    docOccurrenceOf: () => '',
    forEachNode: (visit: (path: string, node: InstanceType<typeof Group>) => void) => { for (const [p, n] of nodes) visit(p, n); },
  };
  const ops: unknown[][] = [];
  setActiveEditTarget({ available: true, persistsTo: 'asset', documentKey: {}, setField: vi.fn(), unsetField: vi.fn(),
    withTransaction: async (_label: string, run: () => Promise<void>) => run(),
    setFieldAsync: async (...args: unknown[]) => { ops.push(args); } } as never);
  try {
    const ctx = { viewer: { registry } } as unknown as Parameters<typeof setDefaultTcp.run>[0];
    expect(setDefaultTcp.enabled(ctx, { path: 'A/2', value: true })).toBe(true);
    await setDefaultTcp.run(ctx, { path: 'A/2', value: true });
    expect(ops).toEqual([['A/1', 'ToolTcp', 'Default', false, true], ['A/2', 'ToolTcp', 'Default', true, false]]);
  } finally { setActiveEditTarget(null); }
}, 30_000);
