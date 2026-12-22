// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { buildRobotProgramSource, getRobotProgramSource, registerRobotProgramSource,
  unregisterRobotProgramSource } from '../src/core/robot-program/rv-robot-program-source';
import { newRobotMoveInstruction, newRobotProgram, type RobotInstruction, type RobotProgram } from '../src/core/robot-program/rv-robot-program';
import { McpRobotTools, createIkCommandDescriptors } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { exportRobotProgram, type RobotProgramExportContext } from '../src/plugins/mcp-bridge/rv-mcp-robot-program-export';
import { _commitInterfaces, _resetConnectStore, getConnectSnapshot } from '../src/core/hmi/connect-state';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
// _resetConnectStore keeps the written interface sequence: every commit needs a newer one.
let interfaceSeq = 1_000_000;

describe('public program source port', () => {
  it('rejects invalid registered options before loading a formatter or building a source', async () => {
    const answer = JSON.parse(await new McpRobotTools(() => undefined)
      .exportProgram('sew-srlprg', undefined, true, false, false, undefined, 'path', { motionSet: 1.5 }));
    expect(answer).toMatchObject({ ok: false, refusal: { code: 'kinematics',
      message: 'Invalid SEW MOVI-C (.srlprg) option "motionSet" (Motion set).' } });
    expect(answer.vendors.find((vendor: { id: string }) => vendor.id === 'sew-srlprg').options)
      .toEqual(expect.arrayContaining([expect.objectContaining({ key: 'motionSet', type: 'number', integer: true })]));
  });

  it('publishes every vendor option on both the command and its MCP alias', () => {
    const descriptor = createIkCommandDescriptors().find(d => d.id === 'ik.program.export')!;
    expect(descriptor.argsSchema).toMatchObject({ toolId: 'number', baseId: 'number', emitHomeAtStart: 'boolean',
      uFrame: 'number', uTool: 'number', snapToPredefined: 'boolean', kinematicNumber: 'number', motionSet: 'number',
      realVarBaseIndex: 'number', coordinateSystem: 'string' });
    expect(descriptor.mcp?.params?.map(parameter => parameter.name)).toEqual(expect.arrayContaining([
      'toolId', 'baseId', 'emitHomeAtStart', 'uFrame', 'uTool', 'snapToPredefined',
      'kinematicNumber', 'motionSet', 'realVarBaseIndex', 'coordinateSystem',
    ]));
    expect(descriptor.readOnly).toBe(true);
    expect(descriptor.macro).toBe(false);
  });

  it('answers unavailable for all private vendors without Private registration', async () => {
    for (const vendor of ['ur-script', 'kuka-krl', 'wandelbots-nova', 'fanuc-ls']) {
      const answer = JSON.parse(await new McpRobotTools(() => undefined).exportProgram(vendor));
      expect(answer).toMatchObject({ ok: false, refusal: { code: 'unavailable' } });
      expect(answer.refusal.message).toContain(vendor);
      expect(answer.vendors.map((v: { id: string }) => v.id)).toEqual(['abb-rapid', 'sew-srlprg']);
    }
  });

  it('registers path without Private and builds through the existing converter', async () => {
    expect(getRobotProgramSource('path')?.id).toBe('path');
    const result = await buildRobotProgramSource('path', { path: null });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.program.Source).toBe('path');
      expect(result.program.Warnings).toContain('No IKPath provided.');
    }
  });

  it('answers unavailable for recording and unknown sources without loading Private', async () => {
    for (const id of ['recording', 'unknown']) {
      expect(getRobotProgramSource(id)).toBeUndefined();
      const result = await buildRobotProgramSource(id, {});
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.refusal.code).toBe('unavailable');
        expect(result.refusal.message).toContain(id);
      }
    }
    const answer = JSON.parse(await new McpRobotTools(() => undefined)
      .exportProgram('abb-rapid', undefined, true, false, false, undefined, 'recording'));
    expect(answer.refusal.code).toBe('unavailable');
  });

  it('supports feature registration, replacement and teardown without stale disposal', async () => {
    const p = newRobotProgram();
    const offOld = registerRobotProgramSource({ id: 'test-feature', build: async () => p });
    const offNew = registerRobotProgramSource({ id: 'test-feature', build: async () => p });
    try {
      offOld();
      const result = await buildRobotProgramSource('test-feature', {});
      expect(result.ok && result.program === p).toBe(true);
      offNew();
      expect(getRobotProgramSource('test-feature')).toBeUndefined();
      registerRobotProgramSource({ id: 'test-feature', build: async () => p });
      unregisterRobotProgramSource('test-feature');
      expect(getRobotProgramSource('test-feature')).toBeUndefined();
    } finally { unregisterRobotProgramSource('test-feature'); }
  });

  it('publishes interface/source arguments on the existing read-only command and MCP mirror', () => {
    const descriptor = createIkCommandDescriptors().find(d => d.id === 'ik.program.export')!;
    expect(descriptor.readOnly).toBe(true);
    expect(descriptor.argsSchema).toMatchObject({ interface: 'string', source: 'string' });
    expect(descriptor.mcp?.params?.map(p => p.name)).toEqual(expect.arrayContaining(['interface', 'source']));
  });
});

describe('shared export IO selection (Option A)', () => {
  async function withRobotInterfaces(program: RobotProgram, check: (exportWith: (interfaceId?: string) => Promise<{
    ok: boolean; files?: { content: string }[]; warnings: string[]; refusal?: { code: string; message: string };
  }>) => Promise<void>) {
    const previous = getConnectSnapshot().interfaces;
    _resetConnectStore();
    _commitInterfaces(++interfaceSeq, [
      { id: 'robot-a', type: 'UniversalRobots', signals: [] },
      { id: 'robot-b', type: 'Kuka', signals: [] },
    ] as never);
    const off = registerRobotProgramSource({ id: 'test-io-export', build: async () => program });
    const context: RobotProgramExportContext = {
      getViewer: () => undefined,
      tierBlock: () => ({ tier: 'pro', maxLiveSolvingRobots: 1, canSolveCobot: true, canSolveChain: true }),
      findPath: () => ({ path: 'Program1', ikPath: { robot: null } as RVIKPath, robotPath: 'Robot' }),
      problemsFor: () => [],
    };
    try {
      await check(async interfaceId => JSON.parse(await exportRobotProgram(context,
        'abb-rapid', 'Program1', true, false, false, interfaceId, 'test-io-export')));
    } finally {
      off(); _resetConnectStore(); _commitInterfaces(++interfaceSeq, previous);
    }
  }

  function program() {
    const p = newRobotProgram<RobotInstruction>();
    p.Name = 'Program1';
    p.Instructions = [{ ...newRobotMoveInstruction(), AnglesSource: 'solved' }];
    return p;
  }

  it('exports without signals, with multiple robot interfaces and no selection', async () => {
    const p = program();
    // Calls, subprograms and dwell instructions alone do not require an IO map.
    p.Instructions.push({ Kind: 'Call', Subprogram: 'Next' });
    p.Subprograms = [{ Name: 'Next', Instructions: [{ Kind: 'Dwell', Seconds: 1 }] }];
    await withRobotInterfaces(p, async exportWith => {
      const result = await exportWith();
      expect(result.ok).toBe(true);
      expect(result.files?.[0].content).toContain('ENDMODULE');
      expect(result.refusal).toBeUndefined();
      expect(result.warnings.some(warning => warning.includes('CONNECT'))).toBe(false);
    });
  });

  it.each(['SetSignalName', 'WaitSignalName', 'PickPlaceSignalName', 'SetOutput', 'WaitInput', 'subprogram'] as const)(
    'refuses a program using %s with multiple interfaces until an interface is selected', async signal => {
      const p = program();
      if (signal === 'subprogram') {
        p.Instructions.push({ Kind: 'Call', Subprogram: 'Next' });
        p.Subprograms = [{ Name: 'Next', Instructions: [
          { ...newRobotMoveInstruction(), AnglesSource: 'solved', WaitSignalName: '#input' },
        ] }];
      } else if (signal === 'SetOutput' || signal === 'WaitInput') {
        p.Instructions.push({ Kind: signal, Signal: { Name: 'Ready', Resolved: true }, Value: true });
      } else {
        Object.assign(p.Instructions[0], { [signal]: '#signal' });
      }
      await withRobotInterfaces(p, async exportWith => {
        const result = await exportWith();
        expect(result.ok).toBe(false);
        expect(result.files).toBeUndefined();
        expect(result.refusal?.code).toBe('interface');
        expect(result.refusal?.message).toContain('robot-a, robot-b');
        expect(result.refusal?.message).toContain('"I/O numbers from"');
        expect(result.refusal?.message).toContain('"interface"');
        expect((await exportWith('robot-a')).ok).toBe(true);
      });
    });
});
