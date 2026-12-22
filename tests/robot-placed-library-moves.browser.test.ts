// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { Group, Object3D } from 'three';
import { resolveMotionKinematics } from '@rv-private/plc/rv-motion-kinematics';
import { RVAssetBlobCache } from '../src/core/engine/rv-asset-blob-cache';
import { setNodeId } from '../src/core/engine/rv-node-id';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { socketCommandFixture } from './helpers/socket-command-fixture';
import { dataUrlOf } from './helpers/nested-placement-fixture';

type Axis = { address: string; type: string; componentType: string };
type Rig = { TCP: { address: string } | string; Axis: (Axis | Omit<Axis, 'address'> & { path: string })[] };
type Node = { name: string; children?: number[]; extras?: { realvirtual?: { RobotIK?: Rig; NodeId?: string } } };

// Reproduce the path-form control in memory. Keep the binary chunk, transforms,
// drive settings, NodeIds and the entire demo program identical.
function pathControl(bytes: ArrayBuffer) {
  const size = new DataView(bytes).getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, size)));
  const nodes: Node[] = json.nodes, paths = new Map<string, string>();
  function visit(index: number, prefix: string) {
    const n = nodes[index], path = prefix + n.name, id = n.extras?.realvirtual?.NodeId;
    if (id) paths.set('#' + id, path);
    for (const child of n.children ?? []) visit(child, path + '/');
  }
  for (const root of json.scenes[json.scene ?? 0].nodes) visit(root, '');
  const rig = nodes.find(n => n.extras?.realvirtual?.RobotIK)!.extras!.realvirtual!.RobotIK!;
  function pathOf(address: string) {
    expect(address).toMatch(/^#.+/);
    const path = paths.get(address);
    if (!path) throw new Error('Dangling CRX reference ' + address);
    return path;
  }
  if (typeof rig.TCP === 'string') throw new Error('Expected the address-form TCP');
  rig.TCP = pathOf(rig.TCP.address);
  expect(rig.Axis).toHaveLength(6);
  rig.Axis = rig.Axis.map(ref => {
    if (!('address' in ref)) throw new Error('Expected the address-form Axis');
    const { address, ...metadata } = ref;
    return { ...metadata, path: pathOf(address) };
  });
  const scene = json.scenes[json.scene ?? 0];
  if (scene.extras?.realvirtual) delete scene.extras.realvirtual.idVersion;
  const encoded = new TextEncoder().encode(JSON.stringify(json)), padded = Math.ceil(encoded.length / 4) * 4;
  const out = new Uint8Array(bytes.byteLength - size + padded);
  out.set(new Uint8Array(bytes, 0, 20)); out.fill(32, 20, 20 + padded); out.set(encoded, 20);
  out.set(new Uint8Array(bytes, 20 + size), 20 + padded);
  const view = new DataView(out.buffer);
  view.setUint32(8, out.length, true); view.setUint32(12, padded, true);
  return out.buffer;
}

function node(id: string, components: object) {
  const n = new Object3D(); n.name = id; n.userData.realvirtual = components; setNodeId(n, id); return n;
}
const ref = (id: string, componentType: string) => ({ type: 'ComponentReference', componentType, address: '#' + id });

it('resolves MotionGroup.Kinematics and moves independent CRX placements like the path-form robot after 5 s', async () => {
  const catalog = await (await fetch('/library/project.json')).json();
  const row = catalog.documents.find((d: { id: string }) => d.id === 'robots-fanuccrx-10ia-l');
  const cache = new RVAssetBlobCache({ bucket: 'rv-test-placed-crx' });
  const bytes = await cache.getBytes('/library/' + row.path, { sha256: row.sha256 });
  expect(bytes.byteLength).toBe(row.sizeBytes);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  expect(Array.from(digest, b => b.toString(16).padStart(2, '0')).join('')).toBe(row.sha256);
  const entry = (id: string, data: ArrayBuffer) => ({ id, documentId: id, name: id, category: 'custom' as const, glbUrl: dataUrlOf(data) });
  const w = await socketCommandFixture(() => {}, [entry('placed-crx', bytes), entry('control-crx', pathControl(bytes))]);
  try {
    const cell = new Group(); cell.name = 'Cell'; setNodeId(cell, 'cell');
    const ids = ['left', 'right', 'control'];
    const goal = [10, -12, 14, 16, -18, 20];
    for (const [index, id] of ids.entries()) {
      const mount = node(id, { AssetSocket: { Accepts: ['robotmount'], Flip: false },
        AssetReference: { assetId: id === 'control' ? 'control-crx' : 'placed-crx' } });
      mount.position.x = 3 * index;
      cell.add(mount, node(id + '-path', { IKPath: { RobotIK: ref(id, 'AssetSocket'), LoopPath: false,
        Path: [ref(id + '-target', 'IKTarget')] } }),
        node(id + '-target', { IKTarget: { AxisPos: goal, InterpolationToTarget: 'Joint', SpeedToTarget: 1 } }));
    }
    await w.load(await objectToGlb(cell), false);
    const registry = w.registry();
    const rigs = ids.map(id => {
      const owner = registry.getNodeByAddress(id + '-path')!;
      owner.userData.realvirtual.MotionGroup = { Kinematics: ref(id, 'AssetSocket') };
      const resolution = resolveMotionKinematics(owner, registry);
      expect(resolution.pending).toBe(false);
      const robot = resolution.robot;
      if (!robot) throw new Error('MotionGroup.Kinematics did not resolve for ' + id);
      const path = registry.componentOn<RVIKPath>(owner, 'IKPath')!;
      expect(path.robot).toBe(robot);
      // The direct relation to the same carried or inner robot must work too.
      owner.userData.realvirtual.MotionGroup.Kinematics = {
        type: 'ComponentReference', componentType: 'RobotIK', address: registry.getAddressForNode(robot.node),
      };
      expect(resolveMotionKinematics(owner, registry).robot).toBe(robot);
      const axes = robot.getAxisDrives();
      expect(axes).toHaveLength(6);
      expect(registry.docOccurrenceOf(robot.getTcpNode()!)).toBe(id);
      for (const drive of axes) expect(registry.docOccurrenceOf(drive.node)).toBe(id);
      return { path, axes, positions: () => axes.map(d => d.currentPosition) };
    });
    const still = rigs[1].positions();
    function move(rig: typeof rigs[number]) {
      const start = rig.positions();
      rig.path.startPath();
      for (let frame = 0; frame < 300; frame++) {
        rig.path.fixedUpdate(1 / 60);
        for (const drive of rig.axes) drive.update(1 / 60);
      }
      const end = rig.positions();
      expect(end).not.toEqual(start);
      expect(end.some(q => Math.abs(q) > 1e-4)).toBe(true);
      return end;
    }
    const left = move(rigs[0]);
    expect(rigs[1].positions()).toEqual(still);
    const right = move(rigs[1]), control = move(rigs[2]);
    for (const actual of [left, right]) actual.forEach((q, i) => expect(q).toBeCloseTo(control[i], 6));
    w.expectIndex();
  } finally { w.dispose(); }
}, 180_000);
