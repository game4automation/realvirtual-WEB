// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, afterEach, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']));
import { componentFieldRefusal } from '../src/core/engine/rv-component-registry';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { placementWriteGuard } from '../src/core/hmi/placement-write-loader';
import { toolSocketWriteFixture } from './helpers/robot-tool-socket-write-fixture';
import { activeTcpCandidates } from '../src/core/hmi/rv-robot-tool-socket-rule';
import { robotToolTcpProvider, setRobotToolTcpProvider } from '../src/core/engine/rv-robot-tool-tcp-port';

const ref = { type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' };
afterEach(() => { setActiveAssetContext(null); setActiveEditTarget(null); });

it('rejects a foreign ActiveTcp through cold MCP and UI commands before opening history', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
  const f = toolSocketWriteFixture('inner');
  f.socket.userData.realvirtual.AssetReference = { assetId: 'tool' };
  const original = { type: 'ComponentReference', componentType: 'ToolTcp', address: 'socket#tip' };
  f.socket.userData.realvirtual.AssetSocket.ActiveTcp = original;
  const args = { path: f.registry.getPathForNode(f.socket)!, type: 'AssetSocket', props: JSON.stringify({ ActiveTcp: null }) };
  const transaction = vi.fn(), setField = vi.fn();
  setActiveAssetContext(null);
  setActiveEditTarget({ available: true, setField, unsetField: vi.fn(), withTransaction: transaction });
  const { McpCommandTools, setGatewayCommandClassesState } = await import('../src/plugins/mcp-bridge/rv-mcp-command-tools');
  ensureComponentCommandsRegistered();
  setGatewayCommandClassesState('none');
  const tools = new McpCommandTools(() => f.viewer);
  expect(await tools.webExecute('component.setFields', JSON.stringify(args))).toContain('tool-tcp-selection-foreign');
  const commands = new CommandRegistry();
  ensureComponentCommandsRegistered(commands);
  const result = await commands.execute('component.setFields', args, { viewer: f.viewer, origin: 'ui' });
  expect(result).toMatchObject({ ok: true, value: { applied: {}, rejected: [
    { field: 'ActiveTcp', reason: expect.stringContaining('tool-tcp-selection-foreign') },
  ] } });
  expect(f.socket.userData.realvirtual.AssetSocket.ActiveTcp).toBe(original);
  expect(transaction).not.toHaveBeenCalled();
  expect(setField).not.toHaveBeenCalled();
});

it.each([
  ['Socket', 'tool-socket-address-required'],
  [{ address: '#socket' }, 'tool-socket-address-required'],
  [{ path: 'Socket' }, 'tool-socket-address-required'],
  [{ type: 'ComponentReference', componentType: 'AssetSocket', address: 'other#socket' }, 'tool-socket-same-file'],
  [{ type: 'ComponentReference', componentType: 'AssetSocket', address: '#plain' }, 'tool-socket-target-required'],
  [{ type: 'ComponentReference', componentType: 'AssetSocket', address: '#missing' }, 'tool-socket-unresolved'],
])('names an invalid declaration %j before a write', (value, code) => {
  const f = toolSocketWriteFixture();
  expect(componentFieldRefusal('RobotIK', {}, { ToolSocket: value }, f.path, f.context)).toContain(code as string);
  expect(componentFieldRefusal('RobotIK', {}, { ToolSocket: ref }, f.path, f.context)).toBeUndefined();
  expect(componentFieldRefusal('RobotIK', {}, { ToolSocket: null }, f.path, f.context)).toBeUndefined();
});

it.each(['inner', 'carried'] as const)('refuses all origins and clear/reset in the %s instance without an editor or history', async placed => {
  const f = toolSocketWriteFixture(placed), commands = new CommandRegistry();
  ensureComponentCommandsRegistered(commands); setActiveAssetContext(null);
  const transaction = vi.fn(), setField = vi.fn(), unsetField = vi.fn();
  setActiveEditTarget({ available: true, setField, unsetField, withTransaction: transaction });
  for (const origin of ['ui', 'mcp', 'shortcut'] as const) {
    for (const value of [ref, null]) {
      const result = await commands.execute('component.setFields',
        { path: f.path, type: 'RobotIK', props: JSON.stringify({ DrawGizmos: false, ToolSocket: value }) },
        { viewer: f.viewer, origin });
      expect(result).toMatchObject({ ok: true, value: { applied: {}, rejected: [
        { field: 'ToolSocket', reason: expect.stringContaining('tool-socket-own-document') },
      ] } });
    }
  }
  expect(f.robot.userData.realvirtual.RobotIK).toEqual({ ToolSocket: ref });
  expect(transaction).not.toHaveBeenCalled(); expect(setField).not.toHaveBeenCalled(); expect(unsetField).not.toHaveBeenCalled();
});

it.each([0, 1, 4, 12])('rejects ToolSocket override keys at depth %s, including null, without applying a sibling field', async depth => {
  for (const value of [ref, null]) {
    let patch: Record<string, unknown> = { byAddress: { '#robot': { RobotIK: { ToolSocket: value } } } };
    for (let i = 0; i < depth; i++) patch = { byAddress: { '#nested': { AssetOverrides: patch } } };
    expect(await placementWriteGuard('AssetOverrides', {}, patch)).toBeDefined();
    const f = toolSocketWriteFixture(), commands = new CommandRegistry(); ensureComponentCommandsRegistered(commands);
    f.robot.userData.realvirtual.AssetOverrides = {};
    const result = await commands.execute('component.setFields',
      { path: f.path, type: 'AssetOverrides', props: JSON.stringify(patch) }, { viewer: f.viewer, origin: 'mcp' });
    expect(result).toMatchObject({ ok: true, value: { applied: {}, rejected: [
      { field: 'byAddress', reason: expect.stringContaining('tool-socket-own-document') },
    ] } });
    expect(f.robot.userData.realvirtual.AssetOverrides).toEqual({});
  }
});

// plan-2807 fix-2 #1: only a new or changed ActiveTcp is checked. A stored choice
// (resolved or not) stays verbatim, so an unrelated override write must pass.
it('passes an unrelated override write next to a stored and an unresolved ActiveTcp, refuses a changed one', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
  const f = toolSocketWriteFixture('inner'), placement = f.robot.parent!;
  const choice = (address: string) => ({ type: 'ComponentReference', componentType: 'ToolTcp', address });
  const stored = { byAddress: {
    '#socket': { AssetSocket: { ActiveTcp: choice('placement/socket#tip') } },
    '#absent': { AssetSocket: { ActiveTcp: choice('placement/absent#tip') } },
    '#cleared': { AssetSocket: { ActiveTcp: null } },
  } };
  placement.userData.realvirtual.AssetOverrides = structuredClone(stored);
  const updateOverlayField = vi.fn(() => true);
  (f.viewer as unknown as { getPlugin: () => unknown }).getPlugin = () => ({ updateOverlayField });
  setActiveAssetContext(null);
  setActiveEditTarget({ available: true, setField: vi.fn(), unsetField: vi.fn(),
    withTransaction: async (_label: string, run: () => Promise<void>) => run() } as never);
  const commands = new CommandRegistry(); ensureComponentCommandsRegistered(commands);
  const path = f.registry.getPathForNode(placement)!;
  const write = (byAddress: Record<string, unknown>) => commands.execute('component.setFields',
    { path, type: 'AssetOverrides', props: JSON.stringify({ byAddress }) }, { viewer: f.viewer, origin: 'mcp' });
  // Key order of the stored reference must not matter.
  const unrelated = { ...structuredClone(stored.byAddress), '#socket': { AssetSocket: { ActiveTcp: {
    address: 'placement/socket#tip', componentType: 'ToolTcp', type: 'ComponentReference' } } },
    '#plain': { WebLabel: { Text: 'x' } } };
  const accepted = await write(unrelated);
  expect(accepted).toMatchObject({ ok: true, value: { rejected: [], applied: { byAddress: unrelated } } });
  expect(updateOverlayField).toHaveBeenCalledOnce();
  const changed = { ...structuredClone(stored.byAddress), '#socket': { AssetSocket: { ActiveTcp: choice('placement/socket#other') } } };
  const refused = await write(changed);
  expect(refused).toMatchObject({ ok: true, value: { applied: {}, rejected: [
    { field: 'byAddress', reason: expect.stringMatching(/^tool-tcp-/) },
  ] } });
  expect(updateOverlayField).toHaveBeenCalledOnce();
});

// fix-2 #8: one candidate rule. The picker offers the provider's availableTcps of the
// robot that mounts this socket; without the port or a mounting robot it returns null.
it('takes ActiveTcp picker candidates from the provider of the mounting robot only', () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
  const f = toolSocketWriteFixture();
  const previous = robotToolTcpProvider();
  const socketAddress = f.registry.getAddressForNode(f.socket);
  f.registry.register('RobotIK', f.path, { node: f.robot });
  const tip = { node: f.plain, name: 'Tip', address: 'tool#tip', marked: true, preferred: true };
  const bare = { node: f.plain, name: null, address: null, marked: false };
  const active = vi.fn(() => ({ node: null, name: null, selection: 'default', selectionState: null, findings: [],
    changePending: false, revision: 1, toolAddress: socketAddress, availableTcps: [tip, bare] }));
  try {
    expect(activeTcpCandidates({ registry: f.registry, node: f.socket })).toBeNull();
    setRobotToolTcpProvider(Object.assign(() => null, { active }));
    expect(activeTcpCandidates({ registry: f.registry, node: f.socket })).toEqual(new Set(['tool#tip']));
    expect(active).toHaveBeenCalledWith(f.robot, f.registry);
    // A socket no robot mounts has no derived candidates.
    expect(activeTcpCandidates({ registry: f.registry, node: f.foreign })).toBeNull();
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']);
    expect(activeTcpCandidates({ registry: f.registry, node: f.socket })).toBeNull();
  } finally { setRobotToolTcpProvider(previous); }
});
