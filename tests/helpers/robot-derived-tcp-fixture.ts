// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Group } from 'three';
import { identified, robotBytes, robotTree } from './robot-placement-fixture';
import { socketLeafFixture } from './socket-leaf-fixture';
import type { RVRobotIK } from '../../src/core/engine/rv-robot-ik';

/** Real GLBs, loader, bake and socket instancer; no replacement TCP getter. */
export async function robotDerivedTcpFixture(placed = false, ownTcp = true) {
  const tree = robotTree(true);
  Object.assign(tree.userData.realvirtual.RobotIK, {
    ToolSocket: { type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' },
    ToolOffset: { x: .12, y: -.03, z: .07 },
    ...(!ownTcp ? { TCP: null } : {}),
  });
  const flange = identified('tool0', 'flange');
  flange.position.set(.011, .023, -.031);
  flange.rotation.y = .3;
  tree.getObjectByName('A6')!.add(flange);
  flange.add(tree.getObjectByName('Snap-ZP-robottcp-robot')!);
  const socket = identified('Socket', 'socket', { AssetSocket: { Accepts: ['robotflange'] } });
  socket.position.set(.025, .04, -.03);
  flange.add(socket);
  flange.add(identified('OtherSocket', 'other-socket', { AssetSocket: {} }));
  const tool = new Group(); tool.name = 'Tool';
  tool.add(identified('Snap-ZP-robotflange', 'tool-mate'));
  const tcp = identified('Snap-ZP-robottcp', 'tool-tcp');
  tcp.position.set(.2, .06, -.08); tcp.rotation.z = Math.PI / 2;
  tool.add(tcp);
  const f = await socketLeafFixture({ placed, files: { robot: await robotBytes(tree), tool: await robotBytes(tool) } });
  const robot = f.registry.getAll<RVRobotIK>('RobotIK')[0].instance;
  return { ...f, robot };
}

/** GLTFExporter uses FileReader in Node save guards, as in bake-published-scenes. */
export function installGlbFileReader(): void {
  if (typeof globalThis.FileReader !== 'undefined') return;
  class NodeFileReader {
    result: ArrayBuffer | string | null = null;
    onload: (() => void) | null = null;
    onloadend: (() => void) | null = null;
    onerror: ((error: unknown) => void) | null = null;
    private finish(value: ArrayBuffer | string): void {
      this.result = value; this.onload?.(); this.onloadend?.();
    }
    readAsArrayBuffer(blob: Blob): void {
      void blob.arrayBuffer().then(value => this.finish(value)).catch(error => this.onerror?.(error));
    }
    readAsDataURL(blob: Blob): void {
      void blob.arrayBuffer().then(value => this.finish(`data:${blob.type};base64,${Buffer.from(value).toString('base64')}`))
        .catch(error => this.onerror?.(error));
    }
  }
  globalThis.FileReader = NodeFileReader as unknown as typeof FileReader;
}
