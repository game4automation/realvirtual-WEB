// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node

/**
 * plan-2585 9.9: `ik.path.setSampleActive` - the session switch of a sample path, a runtime
 * action like `ik.path.run` (class `sim`, no undo step, no macro line, nothing stored).
 * Refusals are named and identical for UI and MCP (commands-mcp 1): no IKPath at the address,
 * Role is not Sample, `active` not a boolean. The IKPath component action "Enable sample" /
 * "Disable sample" is a view of this command (ui-surfaces 8): only on a sample path, its
 * arguments name the path and the opposite of the current switch.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { robotQuickDocumentRig } from './helpers/robot-quick-document-rig';
import { robotPathCommandDescriptors } from '../src/core/hmi/robot-path-command-descriptors';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { createSamplePort, registerOwnProgramProvider, resetOwnProgramForTests } from '../src/core/engine/rv-robot-own-program';
import { componentActionRegistry, type ComponentActionContext } from '../src/core/hmi/rv-component-action-registry';
import { registerIkPathSampleAction } from '../src/core/hmi/ik-path-sample-action';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import type { RobotTools } from '../src/core/engine/rv-robot-tools-types';
import type { RVViewer } from '../src/core/rv-viewer';

const id = 'ik.path.setSampleActive';
const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).reverse().forEach(fn => fn()); resetOwnProgramForTests(); vi.restoreAllMocks(); });

async function rig() {
  const r = await robotQuickDocumentRig(true); cleanups.push(r.dispose);
  const previous = robotTools.current;
  robotTools.current = { ...previous, sample: createSamplePort(() => r.registry) } as RobotTools;
  cleanups.push(() => { robotTools.current = previous; });
  const descriptor = robotPathCommandDescriptors().find(d => d.id === id)!;
  r.commands.register(descriptor); await r.commands.preload([id]);
  const pathPath = r.registry.getPathForNode(r.a.path.node)!;
  const execute = (args: unknown, origin: 'ui' | 'mcp' = 'mcp') => r.commands.execute(id, args, { viewer: r.viewer, origin });
  return { ...r, descriptor, pathPath, execute };
}

describe('ik.path.setSampleActive (plan-2585 9.9)', () => {
  it('is a runtime action: class sim, no macro line', async () => {
    const r = await rig();
    expect(r.descriptor.macro).toBe(false);
    expect(commandClassOf(r.descriptor)).toBe('sim');
  });

  it.each(['ui', 'mcp'] as const)('names the same refusals for %s', async origin => {
    const r = await rig();
    expect(await r.execute({ pathPath: 'No/Such/Path', active: true }, origin))
      .toMatchObject({ ok: false, reason: expect.stringContaining('No IKPath') });
    r.a.path.Role = 'Program';
    expect(await r.execute({ pathPath: r.pathPath, active: true }, origin))
      .toMatchObject({ ok: false, reason: expect.stringContaining('not a sample') });
    r.a.path.Role = 'Sample';
    expect(await r.execute({ pathPath: r.pathPath, active: 'yes' }, origin))
      .toMatchObject({ ok: false, reason: expect.stringContaining('active') });
  });

  it('switches the session state, no history step, nothing stored', async () => {
    const r = await rig();
    r.a.path.Role = 'Sample';
    cleanups.push(registerOwnProgramProvider(() => true));
    expect(robotTools.current!.sample!.state(r.a.path)).toBe('inactive');
    expect(await r.execute({ pathPath: r.pathPath, active: true })).toMatchObject({ ok: true });
    expect(robotTools.current!.sample!.state(r.a.path)).toBe('enabled');
    expect(r.doc.opCount).toBe(0);
    expect(r.a.path.node.userData.realvirtual?.IKPath?.Role).toBeUndefined();
    expect(await r.execute({ pathPath: r.pathPath, active: false })).toMatchObject({ ok: true });
    expect(robotTools.current!.sample!.state(r.a.path)).toBe('inactive');
    expect(r.doc.opCount).toBe(0);
  });

  it('the component action is a view of the command, only on sample paths', async () => {
    const r = await rig();
    registerIkPathSampleAction();
    const action = componentActionRegistry.get('IKPath').find(a => a.command?.id === id)!;
    expect(action).toBeDefined();
    const ctx = { node: r.a.path.node, nodePath: r.pathPath, viewer: r.viewer as unknown as RVViewer,
      componentData: {}, componentType: 'IKPath' } as ComponentActionContext;
    r.a.path.Role = 'Program';
    expect(action.visible?.(ctx)).toBe(false);
    r.a.path.Role = 'Sample';
    cleanups.push(registerOwnProgramProvider(() => true));
    expect(action.visible?.(ctx)).toBe(true);
    expect(typeof action.label === 'function' ? action.label(ctx) : action.label).toBe('Enable sample');
    expect(action.command!.args(ctx)).toEqual({ pathPath: r.pathPath, active: true });
    robotTools.current!.sample!.set(r.a.path, true);
    expect(typeof action.label === 'function' ? action.label(ctx) : action.label).toBe('Disable sample');
    expect(action.command!.args(ctx)).toEqual({ pathPath: r.pathPath, active: false });
    // Registering twice adds no second entry (app-wide, ui-surfaces 6 legacy note).
    registerIkPathSampleAction();
    expect(componentActionRegistry.get('IKPath').filter(a => a.command?.id === id)).toHaveLength(1);
  });
});
