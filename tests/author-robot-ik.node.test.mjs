// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyRobotIk } from '../scripts/author-robot-ik.mjs';
import { seedNodeIdsForFile } from '../src/core/engine/rv-node-id-seed.mjs';

function fixture() {
  return { scene: 0, scenes: [{ nodes: [0] }], nodes: [
    { name: 'FanucCRX-10iA-L', children: [1] },
    { name: 'A1', children: [2], extras: { realvirtual: { Drive: { TargetSpeed: 120 } } } },
    { name: 'TCP', extras: { realvirtual: { Marker: { value: 42 } } } },
  ] };
}
const rig = { fields: {
  TCP: 'FanucCRX-10iA-L/A1/TCP',
  Axis: [{ type: 'ComponentReference', path: 'FanucCRX-10iA-L/A1', componentType: 'Drive', componentIndex: 0 }],
  ToolOffset: { x: 0, y: 0, z: 0.1 },
} };
const apply = (json, value = rig) => applyRobotIk(json, value, [], { rigOnly: true });

test('writes web references with deterministic target IDs and preserves other data', () => {
  const json = fixture();
  const ids = seedNodeIdsForFile(json).ids;
  apply(json);
  const rv = json.nodes[0].extras.realvirtual.RobotIK;
  assert.deepEqual(rv.TCP, { address: `#${ids[2]}` });
  assert.deepEqual(rv.Axis, [{ type: 'ComponentReference', address: `#${ids[1]}`, componentType: 'Drive', componentIndex: 0 }]);
  assert.equal(json.nodes[2].extras.realvirtual.NodeId, ids[2]);
  assert.equal(json.nodes[1].extras.realvirtual.NodeId, ids[1]);
  assert.deepEqual(json.nodes[2].extras.realvirtual.Marker, { value: 42 });
  assert.deepEqual(rv.ToolOffset, rig.fields.ToolOffset);
  const once = structuredClone(json);
  apply(json);
  assert.deepEqual(json, once);
  const fresh = fixture();
  apply(fresh);
  assert.deepEqual(fresh, once);
});

test('preserves authored IDs', () => {
  const json = fixture();
  json.nodes[2].extras.realvirtual.NodeId = 'authored-tcp';
  apply(json);
  assert.deepEqual(json.nodes[0].extras.realvirtual.RobotIK.TCP, { address: '#authored-tcp' });
});

test('refuses missing references and duplicate IDs without mutating JSON', () => {
  for (const duplicate of [false, true]) {
    const json = fixture();
    if (duplicate) {
      json.nodes[1].extras.realvirtual.NodeId = 'duplicate';
      json.nodes[2].extras.realvirtual.NodeId = 'duplicate';
    }
    const before = structuredClone(json);
    assert.throws(() => apply(json, duplicate ? rig : { fields: { ...rig.fields, TCP: 'missing' } }),
      duplicate ? /duplicate authored NodeIds/ : /no node/);
    assert.deepEqual(json, before);
  }
});
