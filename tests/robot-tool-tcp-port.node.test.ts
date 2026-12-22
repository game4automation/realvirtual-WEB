// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { resolve } from 'node:path';
import { identified, robotBytes, robotTree } from './helpers/robot-placement-fixture';
import { socketLeafFixture } from './helpers/socket-leaf-fixture';
import { chainFromAxisDrives } from '../src/core/engine/rv-robot-rig';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { robotToolTcpProvider, setRobotToolTcpProvider } from '../src/core/engine/rv-robot-tool-tcp-port';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { eagerGraphPaths, REPO_ROOT } from './helpers/static-import-graph';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import type { RVViewer } from '../src/core/rv-viewer';
import { robotDerivedTcpFixture } from './helpers/robot-derived-tcp-fixture';

afterEach(() => { vi.restoreAllMocks(); setRobotToolTcpProvider(null); resetProblemsForTests(); });

describe('Community RobotIK without a tool TCP provider', () => {
  it('does not expose candidates without the provider even with the named gate enabled', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
    try { expect(robotToolTcpProvider()).toBeNull(); } finally { vi.unstubAllGlobals(); }
  });

  it.each([false, true])('filled ToolSocket uses the authored TCP and previous FK (placed=%s)', async placed => {
    expect(robotToolTcpProvider()).toBeNull();
    const tree = robotTree(true);
    tree.userData.realvirtual.RobotIK.ToolSocket = { type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' };
    tree.getObjectByName('A6')!.add(identified('Socket', 'socket', {
      AssetSocket: {}, AssetReference: { assetId: 'tool', providerId: 'library-projects', sourceId: 'socket-leaf' },
    }));
    const tool = new Group(); tool.name = 'Tool'; tool.add(identified('Snap-ZP-robottcp', 'tool-tcp'));
    const f = await socketLeafFixture({ filled: true, placed, files: { robot: await robotBytes(tree), tool: await robotBytes(tool) } });
    try {
      const robot = f.registry.getAll<RVRobotIK>('RobotIK')[0].instance;
      const own = f.registry.getNodeByAddress('tcp', f.occurrence)!;
      expect(f.registry.getNodeByAddress('tool-tcp', f.toolOccurrence)).not.toBeNull();
      expect(robot.getTcpNode()).toBe(own);
      robot.invalidateKinematics();
      const baseline = chainFromAxisDrives(robot.node, robot.getAxisDrives(), own, f.host.drives)!;
      const chain = robot.getJointChain()!;
      for (const q of [[0, 0, 0, 0, 0, 0], [32, -48, 61, -93, 54, 90]]) {
        expect(chainFk(chain, q).tcp).toEqual(chainFk(baseline, q).tcp);
      }
      const read = vi.spyOn(f.registry, 'readStoredRef');
      for (let i = 0; i < 100; i++) expect(robot.getJointChain()).toBe(chain);
      expect(read).not.toHaveBeenCalled();
      expect(getProblems().filter(p => p.code.startsWith('tool-'))).toEqual([]);
      const tools = new McpRobotTools(() => ({ registry: f.registry } as RVViewer), { registerCommands: false });
      expect(JSON.parse(await tools.queryGetState())).toMatchObject({ tcpSource: 'tcp', toolAddress: null });
    } finally { f.dispose(); }
  });

  it.each([false, true])('state retains flange fallback without the Commercial feature (placed=%s)', async placed => {
    const f = await robotDerivedTcpFixture(placed, false);
    try {
      await f.attach();
      const tools = new McpRobotTools(() => ({ registry: f.registry } as RVViewer), { registerCommands: false });
      expect(JSON.parse(await tools.queryGetState())).toMatchObject({ tcpSource: 'flange', toolAddress: null });
    } finally { f.dispose(); }
  });

  it('the eager seam reaches only the tiny gate and startup cannot reach the Private body or derivation', () => {
    expect(eagerGraphPaths(resolve(REPO_ROOT, 'src/core/engine/rv-robot-tool-tcp-port.ts')).map(p => p.split(/[\\/]/).pop()).sort()).toEqual(['rv-release-gate.ts', 'rv-robot-tool-tcp-port.ts']);
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const paths = eagerGraphPaths(resolve(REPO_ROOT, entry));
      expect(paths.filter(p => /robot-tool-tcp(?:\.body|-provider)\.ts$/.test(p))).toEqual([]);
    }
  });
});
