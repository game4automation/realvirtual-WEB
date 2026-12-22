// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { parseSnapName } from '../src/core/connect/snap-name-parser';
import { scanAndRegisterSnaps } from '../src/core/connect/snap-scanner';
import { freeSnapsOf, pickSnap } from '../src/core/connect/rv-snap-query';
import { SnapPointRegistry } from '../src/core/engine/rv-snap-point-registry';
import { socketCounterSnap } from '../src/core/engine/rv-asset-socket';
import { RV_ORIG_NAME_KEY } from '../src/core/engine/rv-authored-keys';
import { gltfLoader, detectRenamedNodes, type GltfParserLike } from '../src/core/engine/rv-glb-parse';
import { validateBlueprint } from '../src/core/engine/rv-parametric-blueprint';
import type { LibraryCatalogEntry } from '../src/plugins/layout-planner/rv-layout-store';
import { assembleGlb } from './helpers/glb-fixture';
import { snapNameInventory } from './helpers/snap-name-inventory';

// Only the byte source is replaced. JSON indexing, the shared loader's dedup,
// name reconciliation, scanner, socket policy and matching all run their real code.
const bytesSeam = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../src/core/engine/rv-model-cache', () => ({
  getGlbBytes: bytesSeam.get,
  evictCachedGlbBytes: vi.fn(),
}));
import { clearCache, ensureAssetIndex, findCompatibleLibraryAssets } from '../src/plugins/snap-point/library-snap-index';

function named(name: string): Object3D {
  const node = new Object3D();
  node.name = name;
  return node;
}

function fixture(names: string[]): ArrayBuffer {
  return assembleGlb({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Axis', children: names.map((_, i) => i + 1) }, ...names.map((name) => ({ name }))],
  }, null);
}

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    get length() { return storage.size; },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  });
  clearCache();
  bytesSeam.get.mockReset();
});

afterEach(() => {
  clearCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('snap instance suffix grammar', () => {
  it.each([
    ['Snap-YP-robotmount_2', 'robotmount', 2],
    ['Snap-YP-robotmount_0', 'robotmount', 0],
    ['Snap-YP-robotmount_004', 'robotmount', 4],
    ['Snap-XB-flange-heavy_12', 'flange-heavy', 12],
    ['Snap-ZN-tool_3_part_4', 'tool_3_part', 4],
    ['Snap-YP-robotmount_2_1', 'robotmount_2', 1],
  ] as const)('%s has type %s and instance %i', (name, typeId, instance) => {
    expect(parseSnapName(name)).toMatchObject({ typeId, instance });
  });

  it.each(['robotmount', 'robotmount-2', 'robotmount.2', 'robot_mount', 'robotmount_',
    'robotmount_2a', 'robotmount_2_more', 'robotmount_-2', 'robotmount_2.0', 'robotmount_٢'])('%s has no instance', (typeId) => {
    expect(parseSnapName(`Snap-YP-${typeId}`)).toEqual({
      dir: { axis: 'Y', sign: 'P', code: 'YP' }, typeId, flow: 'out',
    });
  });

  it('still requires a non-empty type before the instance suffix', () => {
    expect(parseSnapName('Snap-YP-_2')).toBeNull();
  });

  it('keeps direction and flow for all nine direction codes', () => {
    for (const code of ['XN', 'XP', 'XB', 'YN', 'YP', 'YB', 'ZN', 'ZP', 'ZB']) {
      const plain = parseSnapName(`Snap-${code}-robotmount`)!;
      expect(parseSnapName(`Snap-${code}-robotmount_2`)).toEqual({ ...plain, instance: 2 });
    }
  });
});

describe('snap consumers keep types and full node names separate', () => {
  it('registers both mounts under robotmount and picks each by its full name', () => {
    const root = named('Axis');
    const first = named('Snap-YP-robotmount'), second = named('Snap-YP-robotmount_2');
    root.add(first, second);
    const registry = new SnapPointRegistry();
    const snaps = scanAndRegisterSnaps(root, registry);
    expect(registry.getCompatible('robotmount')).toEqual(snaps);
    const viewer = { getPlugin: () => ({ id: 'snap-point', getRegistry: () => registry }) } as unknown as Pick<RVViewer, 'getPlugin'>;
    const ctx = { viewer };
    const free = freeSnapsOf(ctx, root);
    expect(free).toHaveLength(2);
    expect(pickSnap(free, first.name)).toEqual({ snap: snaps[0] });
    expect(pickSnap(free, second.name)).toEqual({ snap: snaps[1] });
    expect(pickSnap(free)).toMatchObject({ available: [first.name, second.name] });
    expect(pickSnap(free, 'robotmount')).toHaveProperty('error');
    registry.markOccupied(snaps[0].id, 'robot-1');
    expect(pickSnap(freeSnapsOf(ctx, root))).toEqual({ snap: snaps[1] });
  });

  it('uses _rvOrigName before parsing a loader suffix, without double stripping', () => {
    const root = named('Axis');
    const legacy = named('Snap-YP-robotmount_1');
    legacy.userData[RV_ORIG_NAME_KEY] = 'Snap-YP-robotmount';
    const instanced = named('Snap-YP-robotmount_2_1');
    instanced.userData[RV_ORIG_NAME_KEY] = 'Snap-YP-robotmount_2';
    root.add(legacy, instanced);
    const snaps = scanAndRegisterSnaps(root, new SnapPointRegistry());
    expect(snaps.map((s) => s.typeId)).toEqual(['robotmount', 'robotmount']);
    expect(snaps.map((s) => s.object3D.name)).toEqual([legacy.name, instanced.name]);
    expect(parseSnapName(instanced.userData[RV_ORIG_NAME_KEY])).toHaveProperty('instance', 2);
  });

  it('matches an instance counter-snap through AssetSocket.Accepts', () => {
    const socket = named('Snap-YP-robotmount_2');
    socket.userData.realvirtual = { AssetSocket: { Accepts: ['robotmount'] } };
    const tool = named('Robot');
    const counter = named('Snap-YN-robotmount_4');
    tool.add(counter);
    expect(socketCounterSnap(socket, tool)).toMatchObject({ node: counter, matches: 1, positionMm: 0, rotationRad: 0 });
    counter.userData[RV_ORIG_NAME_KEY] = counter.name;
    counter.name = 'Snap-YN-robotmount_4_1';
    expect(socketCounterSnap(socket, tool)).toMatchObject({ node: counter, matches: 1 });
    delete counter.userData[RV_ORIG_NAME_KEY];
    for (const name of ['Snap-YN-robotmount-4', 'Snap-YN-robotmount.4']) {
      counter.name = name;
      expect(socketCounterSnap(socket, tool)).toBeNull();
    }
  });

  it('indexes authored instances with the same type without decoding a normal asset', async () => {
    const names = ['Snap-YP-robotmount', 'Snap-YP-robotmount_2'];
    bytesSeam.get.mockResolvedValue(fixture(names));
    const parse = vi.spyOn(gltfLoader, 'parseAsync');
    const index = await ensureAssetIndex('axis', '/test/instance-axis.glb');
    expect(index.snaps.map((snap) => [snap.nodeName, snap.typeId])).toEqual(names.map((name) => [name, 'robotmount']));
    expect(parse).not.toHaveBeenCalled();
  });

  it('keeps index/scanner parity when the loader adds _1 after an authored _2', async () => {
    const bytes = fixture(['Snap-YP-robotmount_2', 'Snap-YP-robotmount_2']);
    bytesSeam.get.mockResolvedValue(bytes);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const index = await ensureAssetIndex('axis', '/test/duplicate-instance-axis.glb');
    const gltf = await gltfLoader.parseAsync(bytes, '');
    detectRenamedNodes(gltf.parser as unknown as GltfParserLike);
    const scanned = scanAndRegisterSnaps(gltf.scene, new SnapPointRegistry());
    expect(index.snaps.map((snap) => snap.nodeName).sort()).toEqual(['Snap-YP-robotmount_2', 'Snap-YP-robotmount_2_1']);
    expect(index.snaps.map((snap) => [snap.nodeName, snap.typeId]).sort())
      .toEqual(scanned.map((snap) => [snap.object3D.name, snap.typeId]).sort());
    expect(index.snaps.map((snap) => snap.typeId)).toEqual(['robotmount', 'robotmount']);
  });

  it('re-parses persisted v4 types from authored names while keeping runtime names', async () => {
    const url = '/test/cached-instance-axis.glb';
    const authoredName = 'Snap-YP-robotmount_2';
    const nodeName = `${authoredName}_1`;
    localStorage.setItem(`rv-snap-index-v4:${url}`, JSON.stringify({ catalogId: 'axis', glbUrl: url,
      snaps: [{ ...parseSnapName(authoredName), typeId: 'robotmount_2_1', nodeName, authoredName, nodeIndex: 1, socket: true }],
    }));
    const index = await ensureAssetIndex('axis', url);
    expect(index.snaps[0]).toMatchObject({ typeId: 'robotmount', nodeName, authoredName, socket: true });
    expect(bytesSeam.get).not.toHaveBeenCalled();
  });

  it('suggests a suffixed robot counter-snap for a robotmount socket', async () => {
    bytesSeam.get.mockResolvedValue(fixture(['Snap-YN-robotmount_2']));
    const socket = named('Snap-YP-robotmount_2');
    socket.userData.realvirtual = { AssetSocket: { Accepts: ['robotmount'] } };
    const entry = { id: 'robot', name: 'Robot', glbUrl: '/test/instance-robot.glb' } as LibraryCatalogEntry;
    const matches = await findCompatibleLibraryAssets([entry], 'robotmount', 'YN', 'out', socket);
    expect(matches).toEqual([{ entry, ownSnapName: 'Snap-YN-robotmount_2' }]);
  });

  it('snapList and snapSuggest forward registry types and complete node names', () => {
    const source = readFileSync(new URL('../src/plugins/mcp-bridge/rv-mcp-scene-tools.ts', import.meta.url), 'utf8');
    const list = source.slice(source.indexOf('async queryLayoutSnapList('), source.indexOf('async queryLayoutSnapSuggest('));
    const suggest = source.slice(source.indexOf('async queryLayoutSnapSuggest('));
    expect(list).toMatch(/snapName:\s*s\.object3D\.name/);
    expect(list).toMatch(/typeId:\s*s\.typeId/);
    expect(suggest).toContain('pickSnap(');
    expect(suggest).toContain('target.typeId');
    expect(suggest).toContain('targetSnapName: target.object3D.name');
  });

  it('accepts explicit blueprint snap instances and preserves the snap-array refusal', () => {
    const blueprint = { version: 1, parts: ['Snap-YP-robotmount', 'Snap-YP-robotmount_2'].map((name) =>
      ({ name, role: 'snap', positionMm: [0, 0, 0] })), ops: [] };
    expect(validateBlueprint(blueprint)).toHaveProperty('blueprint');
    expect(validateBlueprint({ ...blueprint, ops: [{ op: 'arrayLinear', target: 'Snap-YP-robotmount_2', count: 1, stepMm: [10, 0, 0] }] }))
      .toHaveProperty('error.code', 'blueprint-invalid');
    expect(validateBlueprint({ ...blueprint, ops: [{ op: 'arrayCircular', target: 'Snap-YP-robotmount_2', count: 1, axis: 'y', angleDeg: 90 }] }))
      .toHaveProperty('error.code', 'blueprint-invalid');
  });
});

describe('snap instance suffix compatibility inventory — WEB public', () => {
  it('has no existing authored Snap-* name ending in _<digits>', () => {
    const inventory = snapNameInventory(fileURLToPath(new URL('../public/', import.meta.url)));
    expect(inventory.glbs).toBeGreaterThan(0);
    expect(inventory.snaps).toBeGreaterThan(0);
    expect(inventory.suffixed, JSON.stringify(inventory.suffixed, null, 2)).toEqual([]);
    console.info(`[snap instance inventory] WEB public: ${inventory.glbs} GLBs, ${inventory.snaps} snaps`);
  });
});
