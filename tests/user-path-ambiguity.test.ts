// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Browser integration complements user-path-ambiguity.node.test.ts: real commands,
// MCP visual choreography, inspector actions and the debug command transport.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { componentActionRegistry, type ComponentActionContext } from '../src/core/hmi/rv-component-action-registry';
import { ensureSimCommandsRegistered, registerRuntimeInspectorActions } from '../src/plugins/sim-controller/sim-commands';
import { McpRuntimeTools } from '../src/plugins/mcp-bridge/rv-mcp-runtime-tools';
import { prepareEditorChoreography, _resetFrameThrottleForTest } from '../src/plugins/mcp-bridge/rv-mcp-editor-feedback';
import { DELTA_PROBES, _resetInFlightForTest } from '../src/plugins/mcp-bridge/rv-mcp-delta-probes';
import { setCommandStepHooks } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { setAiClicks } from '../src/core/hmi/ai-click-choreography-store';
import { driveCommandFixture, driveCommandBridge, debugDriveCommand, withDriveSteps } from './helpers/drive-command-fixture';

beforeAll(() => { ensureSimCommandsRegistered(); registerRuntimeInspectorActions(); });
afterEach(() => {
  setCommandStepHooks(null); commandRegistry.attachViewer(undefined);
  _resetInFlightForTest(); _resetFrameThrottleForTest(); setAiClicks(true); vi.restoreAllMocks();
});

describe('drive command addressing (plan-2317 B15)', () => {
  it.each(['drive.jog', 'drive.stop'])('%s refuses ambiguity with the same UI/registry/MCP reason and details', async command => {
    setAiClicks(false);
    const f = driveCommandFixture(true);
    const ui = commandRegistry.enabled(command, { name: 'A1' }, f.viewer);
    const result = await commandRegistry.execute(command, { name: 'A1' }, { viewer: f.viewer, origin: 'ui' });
    expect(result).toMatchObject({ ok: false, kind: 'disabled',
      reason: "Drive name 'A1' is ambiguous (2 matches) - use a path or address from drive.list",
      details: { code: 'ambiguous-path', candidates: [
        { path: f.paths[0], address: 'p0#axis' }, { path: f.paths[1], address: 'p1#axis' },
      ] } });
    expect(ui).toEqual({ reason: result.ok ? '' : result.reason, details: result.ok ? {} : result.details });
    const mcp = await driveCommandBridge(f.viewer)(command, { name: 'A1' });
    expect(mcp).toMatchObject({ ok: false, kind: 'disabled', error: ui === true ? '' : ui.reason,
      details: ui === true ? {} : ui.details });
    expect(f.drives.every(d => !d.jogForward && !d.jogBackward)).toBe(true);
  });

  it('drive.list paths and addresses jog exactly the listed drive, preserving name', async () => {
    const f = driveCommandFixture(true);
    const list = JSON.parse(await new McpRuntimeTools(() => f.viewer).queryDriveList());
    expect(list.map((d: { name: string; path: string; address: string }) => ({ name: d.name, path: d.path, address: d.address })))
      .toEqual(f.paths.map((path, i) => ({ name: 'A1', path, address: `p${i}#axis` })));
    for (const field of ['path', 'address']) for (const [i, row] of list.entries()) {
      f.drives.forEach(d => d.stop());
      expect(await withDriveSteps(f.viewer, () => commandRegistry.execute('drive.jog', { name: row[field] }, { viewer: f.viewer, origin: 'mcp' }))).toMatchObject({ ok: true });
      expect(f.drives.map(d => d.jogForward)).toEqual(f.drives.map((_, j) => j === i));
    }
  });

  it('unique bare names retain the previous jog and stop values', async () => {
    const f = driveCommandFixture();
    expect(await withDriveSteps(f.viewer, () => commandRegistry.execute('drive.jog', { name: 'A1', forward: false }, { viewer: f.viewer, origin: 'mcp' })))
      .toMatchObject({ ok: true, value: { name: 'A1', jogForward: false, jogBackward: true } });
    expect(f.drives[0].jogBackward).toBe(true);
    expect(await commandRegistry.execute('drive.stop', { name: 'A1' }, { viewer: f.viewer, origin: 'mcp' }))
      .toMatchObject({ ok: true, value: { name: 'A1', stopped: true } });
    expect(f.drives[0].jogBackward).toBe(false);
  });

  it('feedback and delta probes resolve a path to the right drive and reject ambiguity', async () => {
    const f = driveCommandFixture(true);
    const getNode = vi.spyOn(f.registry, 'getNode');
    await prepareEditorChoreography(f.viewer, 'drive.jog', { name: f.paths[1] });
    expect(getNode).toHaveBeenCalledWith(f.paths[1]);
    expect(f.selectPaths).not.toHaveBeenCalled();
    getNode.mockClear();
    await prepareEditorChoreography(f.viewer, 'drive.jog', { name: 'A1' });
    expect(getNode).not.toHaveBeenCalled();
    const probe = DELTA_PROBES['drive.jog'];
    const ctx = { viewer: f.viewer, tool: 'drive.jog', callId: 1 };
    const args = { name: 'p1#axis' };
    const before = probe.before(ctx, args);
    f.drives[1].jogForward = true;
    expect(probe.after(ctx, args, before, { ok: true })?.changed).toContain('p1#axis.jogForward: false→true');
    expect(f.drives[0].jogForward).toBe(false);
  });

  it('inspector actions dispatch the concrete node path and have distinct button keys', async () => {
    const f = driveCommandFixture(true);
    const action = componentActionRegistry.get('Drive').find(a => a.id === 'jog-forward')!;
    const args = f.drives.map((d, i) => action.command!.args({ viewer: f.viewer, node: d.node, nodePath: f.paths[i] } as ComponentActionContext));
    expect(args).toEqual(f.paths.map(name => ({ name, forward: true })));
    const key = commandRegistry.get('drive.jog')!.buttonKey!;
    expect(key(args[0])).not.toBe(key(args[1]));
    await withDriveSteps(f.viewer, () => commandRegistry.execute('drive.jog', args[1], { viewer: f.viewer, origin: 'ui' }));
    expect(f.drives.map(d => d.jogForward)).toEqual([false, true]);
    const execute = vi.spyOn(commandRegistry, 'execute');
    action.onClick({ viewer: f.viewer, node: f.drives[1].node, nodePath: f.paths[1] } as ComponentActionContext);
    await withDriveSteps(f.viewer, () => execute.mock.results.at(-1)!.value);
    expect(execute).toHaveBeenCalledWith('drive.jog', args[1], { origin: 'ui', viewer: f.viewer });
  });

  it('debug Jog/Stop dispatch registry commands and all three drive lookups refuse ambiguity', async () => {
    const f = driveCommandFixture(true);
    const execute = vi.spyOn(commandRegistry, 'execute');
    expect(await debugDriveCommand(f.viewer, 'jogDrive', f.paths[1])).toMatchObject({ success: true });
    expect(execute).toHaveBeenCalledWith('drive.jog', { name: f.paths[1], forward: true }, { origin: 'ui', viewer: f.viewer });
    expect(f.drives.map(d => d.jogForward)).toEqual([false, true]);
    expect(await debugDriveCommand(f.viewer, 'stopDrive', 'p1#axis')).toMatchObject({ success: true });
    expect(f.drives[1].jogForward).toBe(false);
    for (const cmd of ['jogDrive', 'stopDrive', 'moveDrive']) {
      expect(await debugDriveCommand(f.viewer, cmd, 'A1', { position: 20 })).toMatchObject({ success: false,
        error: { details: { code: 'ambiguous-path', candidates: f.paths.map((path, i) => ({ path, address: `p${i}#axis` })) } } });
    }
    expect(await debugDriveCommand(f.viewer, 'moveDrive', 'p1#axis', { position: 20 })).toMatchObject({ success: true });
    expect(f.drives[1].targetPosition).toBe(20); expect(f.drives[0].targetPosition).toBe(0);
  });
});
