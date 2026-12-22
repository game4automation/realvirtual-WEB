// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * A document without placements registers every snap under the model root (snap-point plugin).
 * The DES binding then paired nothing and chains of 3+ conveyors wired by distance alone,
 * backwards. With the plugin present the binding now pairs per owner when the live registry
 * holds no snap of its owners.
 */

import { describe, it, expect } from 'vitest';
import { Object3D } from 'three';
import { acquireBindingConnectionRegistry } from '../../src/core/connect/rv-connection-registry';
import { resolveConnections } from '../../src/core/connect/rv-connection-resolver';
import { scanAndRegisterSnaps } from '../../src/core/connect/snap-scanner';
import { SnapPointRegistry } from '../../src/core/engine/rv-snap-point-registry';

function conveyor(name: string, x: number): Object3D {
  const r = new Object3D();
  r.name = name;
  r.position.set(x, 0, 0);
  for (const [n, dx] of [['Snap-XN-convroll', -0.5], ['Snap-XP-convroll', 0.5]] as const) {
    const s = new Object3D();
    s.name = n;
    s.position.set(dx, 0, 0);
    r.add(s);
  }
  return r;
}

describe('acquireBindingConnectionRegistry with the snap-point plugin', () => {
  it('pairs per owner when the live registry owns the snaps at the model root', () => {
    const model = new Object3D();
    const a = conveyor('A', 0);
    const b = conveyor('B', 1);
    const c = conveyor('C', 2);
    model.add(a, b, c);
    model.updateWorldMatrix(true, true);
    const live = new SnapPointRegistry();
    scanAndRegisterSnaps(model, live, model); // what the plugin does for the main model
    const host = { getPlugin: (id: string) => (id === 'snap-point' ? { getRegistry: () => live } : undefined) };
    const got = acquireBindingConnectionRegistry(host, [a, b, c]);
    expect(got.headless).toBe(true);
    const links = resolveConnections(
      [a, b, c].map((root) => ({ root, kind: 'conveyor', connectionType: 'material-flow' })),
      { registry: got.registry },
    );
    expect(links.filter((l) => l.via === 'snap').map((l) => `${l.from.name}>${l.to.name}`).sort()).toEqual(['A>B', 'B>C']);
  });

  it('keeps the live registry when it owns snaps of the bound roots', () => {
    const a = conveyor('A', 0);
    a.updateWorldMatrix(true, true);
    const live = new SnapPointRegistry();
    scanAndRegisterSnaps(a, live, a);
    const host = { getPlugin: (id: string) => (id === 'snap-point' ? { getRegistry: () => live } : undefined) };
    const got = acquireBindingConnectionRegistry(host, [a]);
    expect(got.headless).toBe(false);
    expect(got.registry).toBe(live);
  });
});

describe('distance stage at the end of a snapped chain', () => {
  it('links the last element to the sink, not back to its own feeder', () => {
    const a = conveyor('A', 0);
    const b = conveyor('B', 1);
    const sink = new Object3D();
    sink.name = 'Sink';
    sink.position.set(1.6, 0, 0);
    const model = new Object3D();
    model.add(a, b, sink);
    model.updateWorldMatrix(true, true);
    const reg = acquireBindingConnectionRegistry({ getPlugin: () => undefined }, [a, b]).registry;
    const links = resolveConnections(
      [
        { root: a, kind: 'conveyor', connectionType: 'material-flow' },
        { root: b, kind: 'station', connectionType: 'material-flow' },
        { root: sink, kind: 'sink', connectionType: 'material-flow' },
      ],
      { registry: reg },
    );
    const pairs = links.map((l) => `${l.from.name}>${l.to.name}`);
    expect(pairs).toContain('A>B');
    expect(pairs).toContain('B>Sink');
    expect(pairs).not.toContain('B>A');
  });
});
