// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, vi } from 'vitest';
import { Object3D, PerspectiveCamera } from 'three';
import type { RVViewer } from '../../src/core/rv-viewer';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { DriveDirection, RVDrive } from '../../src/core/engine/rv-drive';
import { buildMultiDispatcher } from '../../src/core/engine/rv-mcp-tools';
import { McpBridgePlugin } from '../../src/plugins/mcp-bridge-plugin';
import { DebugEndpointPlugin } from '../../src/plugins/debug-endpoint-plugin';

/** These fixtures have manual time; command success now waits for real drive motion. */
export async function withDriveSteps<T>(viewer: RVViewer, run: () => Promise<T>): Promise<T> {
  const timer = setInterval(() => {
    for (const drive of viewer.drives) if (drive.jogForward || drive.jogBackward) drive.update(.02);
  }, 10);
  try { return await run(); } finally { clearInterval(timer); }
}

export function driveCommandFixture(two = false) {
  const registry = new NodeRegistry();
  const drives: RVDrive[] = [];
  const paths = two ? ['Cell/Left/Robot/A1', 'Cell/Right/Robot/A1'] : ['Cell/Robot/A1'];
  for (const [i, path] of paths.entries()) {
    const node = new Object3D(); node.name = 'A1'; setNodeId(node, 'axis');
    registry.registerNode(path, node); registry.registerNodeId(node, `p${i}`);
    const drive = new RVDrive(node); drive.Direction = DriveDirection.RotationZ;
    drive.TargetSpeed = 30; drive.initDrive();
    registry.register('Drive', path, drive); drives.push(drive);
  }
  let selectedPaths: string[] = [];
  const selectPaths = vi.fn((paths: string[]) => { selectedPaths = [...paths]; });
  const camera = new PerspectiveCamera(); camera.position.set(0, 0, 10); camera.updateMatrixWorld();
  const viewer = {
    registry, drives, runtime: { isAttached: true }, camera,
    modes: { activeMode: 'hmi' },
    selectionManager: { getSnapshot: () => ({ selectedPaths }), selectPaths, clear: () => { selectedPaths = []; } },
    leftPanelManager: { isOpen: () => false, open: vi.fn() },
    fitToNodes: vi.fn(), highlighter: { flash: vi.fn() },
  } as unknown as RVViewer;
  return { viewer, registry, drives, paths, selectPaths };
}

/** Actual bridge message dispatcher, including its production command choreography hooks. */
export function driveCommandBridge(viewer: RVViewer) {
  const bridge = new McpBridgePlugin();
  const transport = bridge as unknown as {
    viewer: RVViewer; _aiEnabled: boolean;
    _dispatcher: ReturnType<typeof buildMultiDispatcher>;
    _ws: unknown; _handleMessage(raw: string): Promise<void>;
  };
  transport.viewer = viewer; transport._aiEnabled = true;
  transport._dispatcher = buildMultiDispatcher(bridge.mcpToolInstances);
  const sent: string[] = [];
  transport._ws = { readyState: 1, send: (raw: string) => sent.push(raw) };
  let id = 0;
  return async (command: string, args: Record<string, unknown>) => {
    const callId = ++id;
    await withDriveSteps(viewer, () => transport._handleMessage(JSON.stringify({ type: 'call', id: callId, tool: 'web_execute',
      arguments: { command, args: JSON.stringify(args) } })));
    const frame = sent.map(raw => JSON.parse(raw)).find(frame => frame.id === callId && frame.type === 'result');
    expect(frame).toBeDefined(); expect(frame.error).toBeUndefined();
    return JSON.parse(frame.result);
  };
}

/** Exercise debug dispatch and capture exactly the result sent to the debug server. */
export async function debugDriveCommand(viewer: RVViewer, cmd: string, name: string, extra: Record<string, unknown> = {}) {
  const debug = new DebugEndpointPlugin() as unknown as {
    viewer: RVViewer; _executeCommand(cmd: Record<string, unknown>): Promise<void>;
  };
  debug.viewer = viewer;
  let result: unknown;
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    result = JSON.parse(String(init?.body));
    return new Response('{}');
  });
  try { await withDriveSteps(viewer, () => debug._executeCommand({ id: 1, cmd, name, ...extra })); }
  finally { fetchSpy.mockRestore(); }
  return result;
}
