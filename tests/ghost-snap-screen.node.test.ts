// @vitest-environment node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, test } from 'vitest';
import { Group, Object3D, PerspectiveCamera } from 'three';
import { parseSnapName } from '../src/core/connect/snap-name-parser';
import { isAssetSocket } from '../src/core/engine/rv-asset-socket';
import { RV_ORIG_NAME_KEY } from '../src/core/engine/rv-authored-keys';
import { SnapPointRegistry, type SnapPoint } from '../src/core/engine/rv-snap-point-registry';
import { buildSnapAttachArgs } from '../src/core/hmi/snap-attach-args';
import {
  DROP_SOCKET_RADIUS_PX,
  findBestGhostSnap,
  findGhostSnapNearScreen,
  previewGhostAtSocket,
} from '../src/plugins/snap-point/ghost-snap-match';
import { DEFAULT_MAGNET_RADIUS_M } from '../src/plugins/snap-point/snap-magnetic-controller';

function fixture() {
  // At z = 0, one metre spans 100 CSS pixels on either axis. Aim the
  // cursor 100 px right of centre, at the flange (1, 1, 0).
  const camera = new PerspectiveCamera(90, 2, 0.1, 100);
  camera.position.set(0, 1, 3);
  camera.updateMatrixWorld(true);
  const cursor = { ndcX: 1 / 6, ndcY: 0, width: 1200, height: 600 };
  const registry = new SnapPointRegistry();
  const ghost = new Group();
  const plug = new Object3D();
  plug.name = 'Snap-ZN-robotflange';
  ghost.add(plug);
  ghost.position.set(1, 0, 0);
  ghost.updateMatrixWorld(true);

  function port(x = 1, y = 1, z = 0, name = 'Snap-ZB-robotflange', ownerRoot = new Group()): SnapPoint {
    const object3D = new Object3D();
    object3D.name = name;
    object3D.position.set(x, y, z);
    ownerRoot.add(object3D);
    ownerRoot.updateMatrixWorld(true);
    const snap: SnapPoint = {
      id: object3D.uuid, object3D, ownerRoot, scenePath: name, occupied: false,
      ...parseSnapName(name)!,
    };
    registry.register(snap);
    return snap;
  }

  const match = (filter?: (node: Object3D) => boolean) =>
    findGhostSnapNearScreen(ghost, registry, camera, cursor, DROP_SOCKET_RADIUS_PX, ghost, filter);
  return { ghost, plug, registry, port, match };
}

describe('findGhostSnapNearScreen', () => {
  test('filters ordinary ports before ranking sockets by cursor distance', () => {
    const { port, match } = fixture();
    const ordinary = port(1.05);
    const socket = port(1.15);
    socket.object3D.userData.realvirtual = { AssetSocket: { Accepts: ['robotflange'] } };
    expect(match()?.targetSnap).toBe(ordinary);
    expect(match(isAssetSocket)?.targetSnap).toBe(socket);
  });

  test('socket Accepts overrides both type equality and flow for screen and 3D matches', () => {
    const { ghost, plug, registry, port, match } = fixture();
    plug.name = 'Snap-ZN-custom-tool';
    const socket = port(1, 1, 0, 'Snap-ZN-robotflange');
    socket.object3D.userData.realvirtual = { AssetSocket: { Accepts: ['custom-tool'] } };
    expect(match()?.targetSnap).toBe(socket);
    expect(findBestGhostSnap(ghost, registry, 2, ghost)?.targetSnap).toBe(socket);
    plug.userData.realvirtual = { AssetSocket: { Accepts: ['custom-tool'] } };
    expect(match()).toBeNull();
  });

  test('rejects a matching type omitted from Accepts', () => {
    const { port, match } = fixture();
    port().object3D.userData.realvirtual = { AssetSocket: { Accepts: ['other'] } };
    expect(match()).toBeNull();
  });

  test('parses the authored instance suffix and keeps the runtime node for attachment', () => {
    const { plug, port, match } = fixture();
    plug.name = 'Snap-YN-robotmount_4_1';
    plug.userData[RV_ORIG_NAME_KEY] = 'Snap-YN-robotmount_4';
    port().object3D.userData.realvirtual = { AssetSocket: { Accepts: ['robotmount'] } };
    expect(match()?.ghostSnap).toBe(plug);
  });

  test('matches a flange 1 m above the floor draft, beyond the 3D magnet', () => {
    const { ghost, plug, registry, port, match } = fixture();
    const flange = port();
    expect(findBestGhostSnap(ghost, registry, DEFAULT_MAGNET_RADIUS_M, ghost)).toBeNull();
    const hit = match();
    expect(hit?.targetSnap).toBe(flange);
    expect(hit?.ghostSnap).toBe(plug);
    expect(hit?.distance).toBeCloseTo(0);
  });

  test('previews the tool counter-snap in the registered AssetSocket frame', () => {
    const { ghost, plug, port, match } = fixture();
    const socket = port();
    socket.object3D.userData.realvirtual = { AssetSocket: { Accepts: ['robotflange'] } };
    socket.object3D.rotation.y = Math.PI / 2;
    const parent = new Group();
    parent.position.set(2, 0, -1);
    parent.add(ghost);
    const hit = match();
    expect(hit?.targetSnap).toBe(socket);
    previewGhostAtSocket(ghost, hit!);
    plug.matrixWorld.elements.forEach((value, i) => {
      expect(value).toBeCloseTo(socket.object3D.matrixWorld.elements[i]);
    });
  });

  test('skips a socket with an attached tool even when the static snap is free', () => {
    const { port, match } = fixture();
    port().object3D.userData.realvirtual = {
      AssetSocket: { Accepts: ['robotflange'] }, AssetReference: { assetId: 'other-tool' },
    };
    expect(match()).toBeNull();
  });

  test('skips occupied, incompatible and detached ports under the cursor', () => {
    const { registry, port, match } = fixture();
    registry.markOccupied(port().id, 'other-tool');
    port(1, 1, 0, 'Snap-ZP-belt');
    port(1, 1, 0, 'Snap-ZN-robotflange');
    port().object3D.removeFromParent();
    expect(match()).toBeNull();
  });

  test('excludes the registered draft itself', () => {
    const { ghost, port, match } = fixture();
    port(0, 1, 0, 'Snap-ZB-robotflange', ghost);
    expect(match()).toBeNull();
  });

  test('rejects a port behind the camera that projects onto the cursor', () => {
    const { port, match } = fixture();
    port(-1, 1, 6);
    expect(match()).toBeNull();
  });

  test('uses the screen radius on both axes of a non-square viewport', () => {
    const { port, match } = fixture();
    port(1.4);
    port(1, 1.4);
    expect(match()).toBeNull();
  });

  test('prefers the closer projection even when it is farther away in 3D', () => {
    const { port, match } = fixture();
    port(0.7); // 30 px left
    const closer = port(2.2, 1, -3); // 10 px right at twice the depth
    const hit = match();
    expect(hit?.targetSnap).toBe(closer);
    expect(hit?.distance).toBeCloseTo(10);
  });
});

describe('buildSnapAttachArgs', () => {
  const entry = { id: 'tool', libraryOrigin: { providerId: 'library-projects', sourceId: 'hosted' } };

  test('keeps the library origin and uses a unique placement snap by name', () => {
    const { registry, plug, port } = fixture();
    const target = port();
    expect(buildSnapAttachArgs(target, 'robot', registry, null, entry, plug.name)).toEqual({
      targetId: 'robot', targetSnapName: target.object3D.name, ownSnapName: plug.name,
      catalogId: 'tool', libraryProjectId: 'hosted',
    });
  });

  test('requires an address for a main-model snap or a duplicate name on the same owner', () => {
    const { registry, plug, port } = fixture();
    const owner = new Group();
    const target = port(1, 1, 0, 'Snap-ZB-robotflange', owner);
    const nodes = { getAddressForNode: (node: Object3D) => node === target.object3D ? 'robot#flange' : null };
    expect(buildSnapAttachArgs(target, null, registry, nodes, entry, plug.name)?.targetAddress).toBe('robot#flange');
    port(2, 1, 0, target.object3D.name, owner);
    expect(buildSnapAttachArgs(target, 'robot', registry, nodes, entry, plug.name)?.targetAddress).toBe('robot#flange');
    expect(buildSnapAttachArgs(target, 'robot', registry, null, entry, plug.name)).toBeNull();
  });
});
