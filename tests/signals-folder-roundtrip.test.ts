// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * signals-folder-roundtrip.test.ts — LOP #451: every editor round trip
 * duplicated the `Signals` folder of a component (`Signals`, `Signals_1`, …).
 *
 * `GLTFLoader.createUniqueName` de-duplicates node names FILE-WIDE, so with two
 * components that each own a `Signals` folder the second loads as `Signals_1`
 * (raw name kept in `userData._rvOrigName`). The find-or-create lookup matched
 * the literal name `Signals` only, missed the loaded `Signals_1`, created a
 * second folder under the same component and the save wrote two folders named
 * `Signals` — one more copy per round trip.
 */

import { describe, expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import * as construction from '../src/core/engine/rv-signal-construction';
import type { NodeRegistry } from '../src/core/engine/rv-node-registry';

const { addSignal, findSignalsContainer } = construction;
const SIGNALS_LIKE = /^Signals(_\d+)?$/;

function node(name: string, parent?: Object3D): Object3D {
  const n = new Object3D(); n.name = name; parent?.add(n); return n;
}

function twoConveyors(): Object3D {
  const root = node('Asset');
  for (const c of ['Conv1', 'Conv2']) node('Transport-X', node(c, root));
  return root;
}

function belts(root: Object3D): Object3D[] {
  // The loader de-duplicates names file-wide: the second belt loads as `Transport-X_1`.
  return ['Conv1', 'Conv2'].map((c) => root.getObjectByName(c)!.children.find((k) => /^Transport-X/.test(k.name))!);
}

/** The signals folders directly under `host` (any `Signals` / `Signals_N`). */
function folders(host: Object3D): Object3D[] {
  return host.children.filter((c) => SIGNALS_LIKE.test(c.name));
}

async function reload(root: Object3D, registry?: NodeRegistry) {
  const saved = await exportAssetGlb(root, 'Asset', undefined, undefined, registry ? { registry } : undefined);
  return loadGLB('signals-roundtrip.glb', new Scene(), { data: saved.slice(0), preserveHierarchy: true, loadKinematicsSidecar: false });
}

function provision(loaded: Awaited<ReturnType<typeof reload>>): void {
  const store = new SignalStore();
  for (const belt of belts(loaded.root)) {
    const path = loaded.registry.getPathForNode(belt)!;
    addSignal(belt, 'Transport.Forward', 'PLCOutputBool', store, loaded.registry, { ownerPath: path, at: belt });
  }
}

describe('Signals folder survives editor round trips (LOP #451)', () => {
  it('keeps exactly one Signals folder per component over repeated save / reload / provision', async () => {
    let loaded = await reload(twoConveyors());
    for (let round = 1; round <= 3; round++) {
      provision(loaded);
      for (const belt of belts(loaded.root)) {
        expect(folders(belt).map((f) => f.name), `round ${round} ${belt.parent!.name}`).toHaveLength(1);
        expect(folders(belt)[0].children).toHaveLength(1);
      }
      loaded = await reload(loaded.root, loaded.registry);
    }
    for (const belt of belts(loaded.root)) expect(folders(belt)).toHaveLength(1);
  });

  it('finds a loader-renamed Signals_N folder through its authored name', async () => {
    const root = twoConveyors();
    for (const belt of belts(root)) node('Leaf', node('Signals', belt));
    const loaded = await reload(root);
    const [first, second] = belts(loaded.root);
    expect(findSignalsContainer(first)).toBe(folders(first)[0]);
    expect(findSignalsContainer(second)).toBe(folders(second)[0]);
    expect(folders(second)).toHaveLength(1);
  });

  it('does not multiply a document that already carries duplicate folders', async () => {
    const root = twoConveyors();
    for (const belt of belts(root)) { node('Leaf1', node('Signals', belt)); node('Leaf2', node('Signals', belt)); }
    const loaded = await reload(root);
    const before = belts(loaded.root).map((b) => folders(b).length);
    provision(loaded);
    expect(belts(loaded.root).map((b) => folders(b).length)).toEqual(before);
  });
});
