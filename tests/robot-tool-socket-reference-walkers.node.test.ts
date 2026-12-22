// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { PATH_FIELDS, REFERENCE_FIELDS, planReferenceRewrite, visitReferences, type VisitedReference } from '../src/core/engine/rv-node-path-rewrite.mjs';
import { stampJsonIdentity } from '../src/core/engine/rv-json-identity';

const reference = (form: Record<string, unknown>) => ({ type: 'ComponentReference', componentType: 'AssetSocket', ...form });

it('declares ToolSocket as a frozen reference field shared with the bake, without legacy path-string semantics', () => {
  expect(REFERENCE_FIELDS).toContainEqual({ component: 'RobotIK', field: 'ToolSocket', kind: 'ref' });
  expect(Object.isFrozen(REFERENCE_FIELDS)).toBe(true);
  expect(REFERENCE_FIELDS.every(Object.isFrozen)).toBe(true);
  expect(PATH_FIELDS.filter(e => e.component === 'RobotIK' && e.field === 'ToolSocket')).toEqual([]);
});

it.each(['RobotIK', 'RobotIK_2'])('visits every stored ToolSocket form exactly once on %s', componentKey => {
  for (const form of [{ path: 'Robot/Socket' }, { address: '#socket' }, { unresolvedPath: 'Missing/Socket', reason: 'missing' }]) {
    const value = reference(form), positions: VisitedReference[] = [];
    const extras = { [componentKey]: { ToolSocket: value } };
    visitReferences(extras, pos => positions.push(pos));
    expect(positions).toHaveLength(1);
    expect(positions[0]).toMatchObject({ componentKey, field: 'ToolSocket', kind: 'ref', trail: [], refComponentType: 'AssetSocket', value });
    positions[0].set(reference({ address: '#replacement' }));
    expect(extras[componentKey].ToolSocket).toEqual(reference({ address: '#replacement' }));
    expect(value).toEqual(reference(form));
  }
});

it('rewrites a ToolSocket reference path without changing its reference type', () => {
  const plan = planReferenceRewrite({
    referrers: [{ nodePath: 'Cell/Robot', extras: { RobotIK: { ToolSocket: reference({ path: 'Robot/Socket' }) } } }],
    moves: new Map([['Cell/Robot/Socket', 'Cell/Robot/ToolMount']]),
    resolveOld: () => ({ canonical: 'Cell/Robot/Socket', spelling: 'relative', stage: 'exact', scopeRootPath: 'Cell' }),
  });
  expect(plan.steps).toHaveLength(1);
  expect(plan.steps[0]).toMatchObject({ componentType: 'RobotIK', field: 'ToolSocket', value: reference({ path: 'Robot/ToolMount' }) });
  expect(plan.warnings).toEqual([]);
});

it.each(['RobotIK', 'RobotIK_2'])('JSON identity sees %s.ToolSocket, preserves addresses and unresolved values, and never guesses', componentKey => {
  const toolSocket = reference({ path: 'Robot/Socket' });
  const data = { ToolSocket: toolSocket };
  const json = {
    scene: 0, scenes: [{ name: 'Cell', nodes: [0] }],
    nodes: [
      { name: 'Robot', children: [1], extras: { realvirtual: { NodeId: 'robot', [componentKey]: data } } },
      { name: 'Socket', extras: { realvirtual: { NodeId: 'socket', AssetSocket: {} } } },
    ],
  };
  expect(stampJsonIdentity(json)).toMatchObject({ references: 1, addresses: 1, unresolved: 0 });
  expect(data.ToolSocket).toEqual(reference({ address: '#socket' }));
  const saved = JSON.stringify(json);
  expect(stampJsonIdentity(json)).toMatchObject({ references: 0, addresses: 0, unresolved: 0, written: 0 });
  expect(JSON.stringify(json)).toBe(saved);
  data.ToolSocket = reference({ path: 'Elsewhere/Socket' });
  expect(stampJsonIdentity(json)).toMatchObject({ references: 1, addresses: 0, unresolved: 1 });
  expect(data.ToolSocket).toEqual(reference({ unresolvedPath: 'Elsewhere/Socket', reason: 'missing' }));
  const unresolved = JSON.stringify(json);
  stampJsonIdentity(json);
  expect(JSON.stringify(json)).toBe(unresolved);
});
