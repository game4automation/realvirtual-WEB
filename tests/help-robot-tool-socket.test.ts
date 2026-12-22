// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import guide from '../src/plugins/mcp-bridge/help/robot.md?raw';
import { getAssetReference } from '../src/core/engine/rv-asset-reference';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { ensurePlannerCommandsRegistered } from '../src/plugins/layout-planner/planner-commands';
import { McpCommandTools, setGatewayCommandClassesState } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { socketCommandFixture, SOCKET, type SocketCommandFixture } from './helpers/socket-command-fixture';

const state = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/hmi/scene/scene-store-ref', () => ({ getSceneStore: () => state.store }));
let fixture: SocketCommandFixture | undefined;
afterEach(() => {
  fixture?.dispose();
  fixture = undefined;
  vi.restoreAllMocks();
  resetProblemsForTests();
});

it('executes the three documented socket writes through MCP and refuses detach without targetId', async () => {
  const w = await socketCommandFixture(store => { state.store = store; });
  fixture = w;
  await w.load();
  const doc = w.history();
  ensurePlannerCommandsRegistered();
  setGatewayCommandClassesState('none');
  const commands = new McpCommandTools(w.viewer);
  // The TCP queries need a real RobotIK and are covered by robot-derived-tcp.browser.test.ts.
  const section = guide.split('## Tool on a placed robot')[1].split('\n## ')[0];
  const writes = [...section.matchAll(/^web_execute\("([^"]+)", (\{.*\})\)\r?\n\/\/ (\{.*\})/gm)];
  expect(writes.map(m => m[1])).toEqual(['layout.snapAttach', 'layout.socketReplace', 'layout.detach']);
  const [first, second] = writes.map(m => JSON.parse(m[2]).catalogId);
  expect(second).not.toBe(first);
  for (const [index, [, command, json, expected]] of writes.entries()) {
    if (command === 'layout.detach') {
      const refused = JSON.parse(await commands.webExecute(command, JSON.stringify({ socketAddress: SOCKET })));
      expect(refused).toMatchObject({ command, ok: false, status: 'failed', error: expect.stringContaining('No placement') });
      expect(doc.opCount).toBe(2);
      expect(getAssetReference(w.socket())?.assetId).toBe(second);
    }
    const reply = JSON.parse(await commands.webExecute(command, json));
    expect(reply).toMatchObject(JSON.parse(expected));
    const assetId = [first, second, null][index];
    expect(reply.value).toMatchObject({ socketAddress: SOCKET, assetId });
    if (assetId) expect(reply.value).toMatchObject({ providerId: 'library-projects', sourceId: 'socket-B' });
    expect(getAssetReference(w.socket())?.assetId ?? null).toBe(assetId);
    expect(doc.opCount).toBe(index + 1);
    w.expectIndex();
  }
});
