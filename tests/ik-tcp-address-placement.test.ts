// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Scene } from 'three';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { readGlbJson } from '../src/core/engine/rv-binary-resources';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { addressedRobotBytes, TCP_ID } from './helpers/addressed-robot-fixture';
import { bootRealLoaderViewer, dataUrlOf, documentBytes } from './helpers/nested-placement-fixture';

describe('plan-2305 B12 — a saved RobotIK.TCP address', () => {
  it('survives the main-model bake and resolves to the component-free TCP', async () => {
    const bytes = await addressedRobotBytes();
    const json = readGlbJson(bytes)! as {
      scenes: Array<{ extras?: { realvirtual?: { RobotIK?: unknown } } }>;
      nodes: Array<{ name?: string; extras?: { realvirtual?: { RobotIK?: { TCP?: unknown } } } }>;
    };
    expect(json.scenes[0].extras?.realvirtual?.RobotIK).toBeUndefined();
    expect(json.nodes.find(node => node.name === 'Robot')?.extras?.realvirtual?.RobotIK?.TCP).toEqual({ address: `#${TCP_ID}` });
    const bakeRegistry = new BakeRegistry();
    const loaded = await loadBakedGLB('addressed-robot.glb', new Scene(), { data: bytes, bakeRegistry });
    try {
      const robots = loaded.registry.getAll<RVRobotIK>('RobotIK');
      expect(robots).toHaveLength(1);
      const robot = robots[0].instance;
      expect(robot.node).toBe(loaded.root.children.find(node => node.name === 'Robot'));
      const tcp = loaded.registry.getNodeByAddress(TCP_ID);
      expect(tcp, 'the address alone must claim the TCP during bake').not.toBeNull();
      expect(robot.getTcpNode()).not.toBeNull();
      expect(robot.getTcpNode()).toBe(tcp);
      expect(robot.getJointChain()?.tcpLocalOffset[1]).toBeCloseTo(0.125, 9);
    } finally {
      bakeRegistry.releaseAll();
      loaded.bakedAsset?.dispose();
    }
  });

  it('resolves the same address on an asset node in each placement occurrence', async () => {
    const url = dataUrlOf(await addressedRobotBytes());
    const bytes = await documentBytes([
      { id: 'nid-robot-placement-a', name: 'RobotA', url },
      { id: 'nid-robot-placement-b', name: 'RobotB', url, pos: [15, 0, 0] },
    ]);
    const { h } = await bootRealLoaderViewer();
    try {
      // The production viewer uses PlacementInstancer + ModelCache and the
      // same bake recipe as loadBakedGLB; wait for occurrence registration.
      await h.viewer.loadModel('addressed-layout.glb', { data: bytes });
      await h.viewer.whenSceneReady();
      expect(h.viewer.bakeRegistry.stats().instances).toBe(2);
      const registry = h.viewer.registry!;
      const robots = registry.getAll<RVRobotIK>('RobotIK');
      expect(robots).toHaveLength(2);
      for (const { instance: robot } of robots) {
        const occurrence = registry.docOccurrenceOf(robot.node);
        expect(occurrence).toBeTruthy();
        expect(robot.node.name).toBe('Robot');
        expect(registry.rootOfOccurrence(occurrence!)).toBe(robot.node.parent);
        expect(registry.isReferenceNode(robot.node)).toBe(false);
        const tcp = registry.getNodeByAddress(TCP_ID, occurrence!);
        expect(tcp, 'separate survival probe: TCP exists inside this placement').not.toBeNull();
        expect(robot.getTcpNode(), 'B12: the referrer and TCP belong to the same asset occurrence').not.toBeNull();
        expect(robot.getTcpNode()).toBe(tcp);
        expect(robot.getJointChain()?.tcpLocalOffset[1]).toBeCloseTo(0.125, 9);
      }
    } finally {
      h.dispose();
    }
  });
});
