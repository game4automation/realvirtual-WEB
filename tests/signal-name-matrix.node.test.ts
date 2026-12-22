// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { loadPlacementSignalProblems } from '../src/core/engine/rv-signal-placement-problems';
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import gates from '../release-gates.json';
import { releasedGateIds } from '../scripts/lib/rv-release-gates.mjs';
import { registerSignal, resolveSignalName } from '../src/core/engine/rv-signal-construction';
import { resolveSignalAccessName, signalPlacementScopeNode } from '../src/core/engine/rv-signal-placement-scope';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { INTEGRATED_REFERENCE_TYPE } from '../src/core/engine/rv-reference-integrate';
import { clearAllProblems } from '../src/core/hmi/problems-store';

const rows = [
  { name: 'X', global: false, generated: false, access: 'X' },
  { name: 'X', global: true, generated: false, access: '/X' },
  { name: '/X', global: false, generated: false, access: '/X' },
  { name: '/X', global: true, generated: false, access: '/X' },
  { name: 'A.B', global: false, generated: false, access: 'A.B' },
  { name: 'X', global: false, generated: true, access: 'X' },
  { name: 'X', global: true, generated: true, access: 'X' }, // Generated keeps its legacy rule
  { name: '/X', global: false, generated: true, access: '/X' },
];
const contexts = ['standalone', 'placement', 'nested', 'integrated', 'nested-integrated', 'marker'] as const;
function fixture(context: typeof contexts[number]) {
  const parent = new Object3D(); parent.name = 'P';
  parent.userData.realvirtual = context.endsWith('integrated') ? { InstanceScope: {}, [INTEGRATED_REFERENCE_TYPE]: {} }
    : context === 'marker' ? { InstanceScope: {} }
      : context === 'placement' || context === 'nested' ? { LayoutObject: {} } : {};
  if (context.startsWith('nested')) {
    const outer = new Object3D(); outer.name = 'Cell'; outer.userData.realvirtual = { LayoutObject: {} }; outer.add(parent);
  }
  const signal = new Object3D(); signal.name = 'Leaf'; parent.add(signal);
  return { signal, parent };
}
for (const on of [false, true]) describe(`F16 name matrix: gate ${on}`, () => {
  beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', on ? ['signals.placementLocal'] : []));
  afterEach(() => { vi.unstubAllGlobals(); clearAllProblems(); });
  for (const context of contexts) it.each(rows)(`${context}: $name Global=$global Generated=$generated`, row => {
    const { signal, parent } = fixture(context);
    const placed = !['standalone', 'marker'].includes(context);
    const scope = context.startsWith('nested') ? 'Cell.P' : context === 'standalone' ? '' : 'P';
    const stripped = row.name.replace(/^\//, '');
    const scoped = row.name.startsWith('/') || !scope ? stripped : `${scope}.${row.name}`;
    const expected = row.generated ? scoped : !on ? row.name
      : row.global || row.name.startsWith('/') || !placed ? stripped : `${scope}.${row.name}`;
    const data = { Name: row.name, Global: row.global, Generated: row.generated };
    signal.userData.realvirtual = { PLCInputBool: data };
    const store = new SignalStore(), registry = new NodeRegistry();
    registry.registerNode('P/Leaf', signal);
    registerSignal(signal, 'PLCInputBool', data, 'P/Leaf', store, registry);
    expect(resolveSignalName(signal, data)).toEqual({ local: row.name, runtime: expected, generated: row.generated });
    expect(store.exactNameForPath('P/Leaf')).toBe(expected);
    expect(signalPlacementScopeNode(signal)).toBe(placed ? parent : null);
    const accessExpected = !on ? row.access : row.access.startsWith('/') ? 'X'
      : placed ? `${scope}.${row.access}` : row.access;
    expect(resolveSignalAccessName(signal, row.access)).toBe(accessExpected);
    if (on && (placed || !row.generated)) expect(accessExpected).toBe(expected);
  });

  it('uses Name, original-name override, then node name, without double prefixing', () => {
    const { signal } = fixture('placement');
    expect(resolveSignalName(signal, {}, 'Original').runtime).toBe(on ? 'P.Original' : 'Original');
    expect(resolveSignalName(signal, {}).runtime).toBe(on ? 'P.Leaf' : 'Leaf');
    expect(resolveSignalAccessName(signal, 'Missing')).toBe(on ? 'P.Missing' : 'Missing');
  });
  it.todo('A2: script reads/writes/subscriptions use the shared access key');
  it.todo('A2: operator-panel checks/reads/writes/subscriptions use the shared access key');
  it.todo('B: ST implicit, @signal and @local bindings use the F16 registration key');
});

// Thomas 2026-12-10 accepted plan-2713 and promoted the gate to stable (development -> beta -> stable, one step per landing).
it('ships signals.placementLocal as stable to the customer audience', () => {
  expect(gates.gates['signals.placementLocal'].stage).toBe('stable');
  expect(releasedGateIds(gates, 'customer')).toContain('signals.placementLocal');
});

beforeAll(loadPlacementSignalProblems);
