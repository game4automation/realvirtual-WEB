// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { createIkCommandDescriptors, ensureIkCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { callClassOf, commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { CommandRegistry, type CommandImpl } from '../src/core/hmi/rv-command-registry';
import { robotQuickDescriptors } from '../src/core/hmi/robot-command-descriptors';
import { robotPathCommandDescriptors } from '../src/core/hmi/robot-path-command-descriptors';
import type { RVViewer } from '../src/core/rv-viewer';

describe('plan-2214 final descriptors', () => {
  const descriptors = createIkCommandDescriptors();
  it('exposes cancellable run as a sim job without recording or mirror', () => {
    const run = descriptors.find(d => d.id === 'ik.path.run')!;
    expect(run).toMatchObject({ toolClass: 'sim', timeoutMs: 600000, cancellable: true, macro: false, readOnly: false });
    expect(run.mcp).toBeUndefined();
    expect(run.undoLabel).toBeUndefined();
    const robotStop = descriptors.find(d => d.id === 'ik.robot.stop')!;
    expect(robotStop).toMatchObject({ toolClass: 'sim', macro: false, readOnly: false, argsSchema: { robotPath: 'string' } });
    expect(robotStop.mcp).toBeUndefined();
    const stop = descriptors.find(d => d.id === 'ik.path.stop')!;
    expect(stop).toMatchObject({ toolClass: 'sim', macro: false, readOnly: false });
    expect(stop.timeoutMs).toBeUndefined();
    expect(stop.mcp).toBeUndefined();
  });
  it('classifies runtime TCP selection through execute and batch as simulation', () => {
    const d = descriptors.find(d => d.id === 'ik.robot.selectTcp')!;
    expect(d).toMatchObject({ macro: false, toolClass: 'sim', readOnly: false });
    expect(d.undoLabel).toBeUndefined();
    const step = { command: d.id, args: { path: 'Robot', tcp: 'Backen' } };
    const lookup = (id: string) => id === d.id ? commandClassOf(d) : undefined;
    expect(callClassOf('web_execute', step, lookup, () => undefined, 'file')).toBe('sim');
    expect(callClassOf('web_batch', { steps: [step] }, lookup, () => undefined, 'file')).toBe('sim');
  });

  it('classifies moveTcp and check without mirrors or undo', () => {
    for (const id of ['ik.robot.moveTcp', 'ik.path.check']) {
      const d = descriptors.find(d => d.id === id)!;
      expect(d.readOnly).toBe(id === 'ik.path.check');
      expect(d.macro).toBe(false);
      expect(commandClassOf(d)).toBe(id === 'ik.path.check' ? 'read' : 'sim');
      expect(d.mcp).toBeUndefined(); expect(d.undoLabel).toBeUndefined();
      expect(d.timeoutMs).toBeUndefined(); expect(d.cancellable).toBeUndefined();
    }
  });
  it('declares setGrip as an undoable recorded edit without a mirror', () => {
    const d = descriptors.find(d => d.id === 'ik.target.setGrip')!;
    expect(d).toMatchObject({ macro: true, readOnly: false, undoLabel: 'Set waypoint grip' });
    expect(commandClassOf(d)).toBe('edit'); expect(d.mcp).toBeUndefined();
  });
  it('preserves all fourteen existing commands and their classification', () => {
    const existingIds = [
      'ik.robot.list', 'ik.robot.chain', 'ik.robot.state', 'ik.robot.verifyFk', 'ik.robot.rigDiagnose',
      'ik.path.inspect', 'ik.program.export', 'ik.robot.rig', 'ik.path.create', 'ik.target.add',
      'ik.target.set', 'ik.target.remove', 'ik.target.reorder', 'ik.target.solve',
    ];
    const additions2214 = [
      'ik.robot.teach', 'ik.robot.goTo', 'ik.robot.jog', 'ik.path.run', 'ik.path.stop', 'ik.robot.stop',
      'ik.path.selectFirstProblem', 'ik.robot.moveTcp', 'ik.robot.selectTcp', 'ik.path.check', 'ik.target.setGrip',
      'ik.robot.setExternalAxis', 'ik.robot.clearExternalAxis', 'ik.robot.setHomeJoints',
      'ik.target.insert',
    ];
    const additionsP4 = ['ik.target.openStBinding'];
    const additionsJ2 = ['ik.robot.configurations', 'ik.robot.previewConfiguration', 'ik.robot.switchConfiguration'];
    // Plan-2561 adds the undoable WorkObject home edit to the robot command family.
    const additions2561 = ['ikPath.setWorkObjectHome'];
    // plan-2562 Phase 1
    const additions2562 = ['ik.target.teach', 'ik.target.setInterpolation'];
    // plan-2585 P2: enable or disable the sample path of a library robot (sim class, no undo).
    // plan-2585 UI fix (Thomas 05.12.): session Rotate toggle and the toolbar's Edit parameters panel (UI state, no undo).
    const additions2585 = ['ik.path.setSampleActive', 'ik.robot.toggleRotation', 'ik.target.toggleParameters'];
    // plan-2664 P2: read-only solution list (web_query) and the toolbar's Solutions popover toggle (UI state, no undo).
    const additions2664 = ['ik.target.solutions', 'ik.target.toggleSolutions'];
    // plan-2665: ST generation from a path, PLC point name and the read-only ST usage list.
    const additions2665 = ['ik.path.generateSt', 'ik.target.nameForPlc', 'ik.target.setPlcName', 'ik.target.stUsages'];
    // plan-2726 P1: the point-kind seam's configuration choice for any point kind (IKTarget or MotionTarget).
    const additions2726 = ['robot.point.chooseConfiguration'];
    // Pin the complete id set: missing commands, duplicates and unnamed additions fail.
    expect(descriptors.map(d => d.id).sort()).toEqual([...existingIds, ...additions2214, ...additionsP4, ...additionsJ2, ...additions2562, ...additions2561, ...additions2585, ...additions2664, ...additions2665, ...additions2726].sort());
    expect(descriptors.find(d => d.id === 'ik.target.stUsages')).toMatchObject({ readOnly: true, toolClass: 'read', macro: false });
    // plan-2665 P3: the form opener only reads; the write stays ik.target.setPlcName (one undo step, macro line).
    expect(descriptors.find(d => d.id === 'ik.target.nameForPlc')).toMatchObject({ readOnly: true, toolClass: 'read', macro: false });
    const solutions = descriptors.find(d => d.id === 'ik.target.solutions')!;
    expect(solutions).toMatchObject({ scope: 'none', readOnly: true, toolClass: 'read', macro: false, argsSchema: { targetPath: 'string' } });
    expect(commandClassOf(solutions)).toBe('read'); expect(solutions.undoLabel).toBeUndefined();
    const toggleSolutions = descriptors.find(d => d.id === 'ik.target.toggleSolutions')!;
    expect(toggleSolutions).toMatchObject({ scope: 'none', readOnly: false, toolClass: 'edit', macro: false });
    expect(toggleSolutions.undoLabel).toBeUndefined(); expect(toggleSolutions.mcp).toBeUndefined();
    expect(descriptors.find(d => d.id === 'ik.path.setSampleActive')).toMatchObject({ toolClass: 'sim', macro: false, readOnly: false });
    const rotate = descriptors.find(d => d.id === 'ik.robot.toggleRotation')!;
    expect(rotate).toMatchObject({ scope: 'none', readOnly: false, toolClass: 'edit', macro: false });
    expect(rotate.undoLabel).toBeUndefined(); expect(rotate.mcp).toBeUndefined();
    const parameters = descriptors.find(d => d.id === 'ik.target.toggleParameters')!;
    expect(parameters).toMatchObject({ scope: 'none', readOnly: false, toolClass: 'edit', macro: false });
    expect(parameters.undoLabel).toBeUndefined(); expect(parameters.mcp).toBeUndefined();
    for (const id of additions2562) {
      const matches = descriptors.filter(d => d.id === id);
      expect(matches, id).toHaveLength(1);
      expect(matches[0]).toMatchObject({ readOnly: false, macro: true, toolClass: 'edit' });
      expect(commandClassOf(matches[0])).toBe('edit');
      expect(matches[0].undoLabel).toBe(id === 'ik.target.teach' ? 'Teach path point' : 'Set interpolation');
    }
    for (const id of additionsJ2) {
      const d = descriptors.find(d => d.id === id)!;
      expect(d.readOnly).toBe(id === 'ik.robot.configurations');
      expect(d.macro).toBe(false);
      expect(commandClassOf(d)).toBe(id === 'ik.robot.configurations' ? 'read' : 'sim');
    }
    for (const id of additions2561) {
      const d = descriptors.find(d => d.id === id)!;
      expect(d.readOnly).toBe(false);
      expect(d.macro).toBe(true);
      expect(commandClassOf(d)).toBe('edit');
    }
    const writes = ['ik.robot.rig', 'ik.path.create', 'ik.target.add', 'ik.target.set', 'ik.target.remove', 'ik.target.reorder', 'ik.target.solve'];
    for (const id of existingIds) {
      const matches = descriptors.filter(d => d.id === id);
      expect(matches, id).toHaveLength(1);
      const d = matches[0];
      const write = writes.includes(d.id);
      expect(d.readOnly).toBe(!write);
      expect(d.macro ?? false).toBe(write);
      expect(commandClassOf(d)).toBe(write ? 'edit' : 'read');
      expect(d.timeoutMs).toBeUndefined();
      expect(d.cancellable).toBeUndefined();
      expect(d.toolClass).toBeUndefined();
      if (write || d.id === 'ik.program.export') expect(d.mcp).toBeDefined();
    }
  });
});

describe('IK family registration after component activation', () => {
  it('preserves feature descriptors, pending dispatch and loaded gates when MCP fills the family', async () => {
    const registry = new CommandRegistry(), viewer = {} as RVViewer;
    let release!: (impl: CommandImpl<never, unknown>) => void;
    const reason = 'Teaching is unavailable in this document';
    const loaded: CommandImpl<never, unknown> = { enabled: () => ({ reason }), run: () => undefined,
      resolveArgs: (_ctx, args) => args };
    // Control only the loading seam; registration and the in-flight prepare use the real registry.
    const feature = [...robotQuickDescriptors(), ...robotPathCommandDescriptors()].map(d =>
      d.id === 'ik.robot.teach' ? { ...d, impl: () => new Promise<CommandImpl<never, unknown>>(resolve => { release = resolve; }) } : d);
    for (const d of feature) registry.register(d);
    const pending = registry.prepare('ik.robot.teach', { handle: null, selection: [] }, {}, viewer);
    ensureIkCommandsRegistered(registry);
    for (const d of feature) expect(registry.get(d.id), d.id).toBe(d);
    expect(registry.get('ik.path.create')).toBeDefined();
    expect(commandClassOf(registry.get('ik.target.remove')!)).toBe('edit');
    expect(registry.get('ik.target.remove')?.mcp?.tool).toBe('web_robot_target_remove');
    release(loaded);
    expect(await pending).toMatchObject({ ok: true, args: {}, resolved: true });
    expect(registry.enabled('ik.robot.teach', {}, viewer)).toEqual({ reason });
    const version = registry.getSnapshot();
    ensureIkCommandsRegistered(registry);
    expect(registry.getSnapshot()).toBe(version);
    expect(registry.enabled('ik.robot.teach', {}, viewer)).toEqual({ reason });
    for (const d of feature) expect(registry.get(d.id), d.id).toBe(d);
  });
});
