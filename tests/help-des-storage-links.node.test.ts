// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * help-des-storage-links.node.test.ts — drift guard of three statements `web_help("des")` and
 * `web_help("plc")` make about things an agent otherwise has to read source for (C12,
 * 2026-11-20): the Storage fields and defaults, the reach of the distance link stage, the X
 * mirror between the `Slot*` fields and a blueprint's frame, and the conveyor's `Flow.*` signals.
 *
 * The guide is checked against the code it describes; a renamed field, another default or
 * another radius fails here instead of misleading the next agent.
 */
import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import DES_RAW from '../src/plugins/mcp-bridge/help/des.md?raw';
import PLC_RAW from '../src/plugins/mcp-bridge/help/plc.md?raw';
import SIMULATION_RAW from '../src/plugins/mcp-bridge/help/simulation.md?raw';
import CONVEYOR_RAW from '../src/behaviors/Conveyor.ts?raw';
import { createDesRunCommandDescriptors } from '../src/core/hmi/des-run-commands';
import { Storage } from '../src/plugins/des/material-flow/Storage';
import { distanceStageRadius, type Connectable } from '../src/core/connect/rv-connection-resolver';
import { unityPositionToGltf } from '../src/core/engine/rv-coordinate-utils';

// The guides are checked in with LF and read with the line endings of the checkout.
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const DES = lf(DES_RAW);
const PLC = lf(PLC_RAW);
const CONVEYOR = lf(CONVEYOR_RAW);
const SIMULATION = lf(SIMULATION_RAW);

const section = (text: string, from: string, to: string): string => {
  const start = text.indexOf(from);
  expect(start, from).toBeGreaterThanOrEqual(0);
  return text.slice(start, text.indexOf(to, start + from.length));
};

describe('web_help("des"): Storage', () => {
  const guide = section(DES, '## Storage: buffer and rack locations', '\n## ');
  const schema = Storage.schema as Record<string, { default?: unknown }>;

  it('names only fields the Storage has, and every slot field', () => {
    const named = [...guide.matchAll(/`((?:Slot|Auto|Max)[A-Za-z]*|Strategy)(?:[=`*/])/g)].map(m => m[1]);
    expect(named.length).toBeGreaterThan(8);
    for (const field of named) {
      // `SlotOrigin*` / `SlotOriginX/Y/Z` are prefixes of the three origin fields.
      const known = field in schema || Object.keys(schema).some(key => key.startsWith(field));
      expect(known, field).toBe(true);
    }
    for (const field of Object.keys(schema).filter(key => key.startsWith('Slot'))) {
      expect(guide.includes(field) || guide.includes(field.slice(0, -1)), field).toBe(true);
    }
  });

  it('states the defaults the schema has', () => {
    expect(schema.Strategy.default).toBe('FIFO');
    expect(guide).toContain('`FIFO` (default');
    expect(schema.AutoRelease.default).toBe(false);
    expect(guide).toContain('`AutoRelease=false` (default)');
    expect(guide).toContain(`\`MaxCapacity\` (default ${schema.MaxCapacity.default})`);
    expect(Storage.kind).toBe('storage');
  });

  it('the Slot* values are mirrored in X against the glTF frame of a blueprint', () => {
    const p = unityPositionToGltf(1, 2, 3);
    expect([p.x, p.y, p.z]).toEqual([-1, 2, 3]);
    expect(guide).toContain('NEGATIVE `SlotPitchX`');
  });
});

describe('web_help("des"): links by distance', () => {
  it('states the radius the distance stage really uses', () => {
    const guide = section(DES, '## Links by distance', '\n## ');
    const metres = distanceStageRadius({ root: new Object3D(), kind: 'conveyor', connectionType: 'material-flow' } as Connectable);
    expect(metres).toBe(1);
    expect(guide).toContain(`within ${metres} m`);
    expect(guide).toContain(`\`radiusMm\` ${metres * 1000}`);
  });
});

describe('web_help("plc"): the conveyor signals', () => {
  it('names exactly the Flow signals a conveyor declares', () => {
    const declared = [...section(CONVEYOR, 'const SIGNALS = {', '} as const').matchAll(/^\s+([A-Za-z]+):\s+'PLC/gm)].map(m => m[1]);
    expect(declared.sort()).toEqual(['Occupied', 'PartCount', 'Run', 'Running']);
    const guide = section(PLC, 'A conveyor publishes four signals', 'Find the names with');
    for (const name of declared) expect(guide, name).toContain(`\`Flow.${name}\``);
    expect(guide).toContain('`InstanceScope`');
    expect(guide).toContain('(* @signal: Einlauf_3.Flow.Run *)');
  });
});

/** C13: the one rule for waiting for a DES run, in the des guide and the simulation guide. */
describe('web_help: waiting for a DES run (C13)', () => {
  it('des and simulation state the one rule', () => {
    const rule = section(DES, '**Waiting for a run:**', '\n\n');
    for (const part of ['`des.run`', '`until`', '120 s', '`jobId`', '`web_macro_status`', 'report[0].value', 'shell sleep']) expect(rule, part).toContain(part);
    // What makes web_execute answer a job at once: the time limit of des.run is above 120 s.
    expect(createDesRunCommandDescriptors().find(d => d.id === 'des.run')!.timeoutMs).toBeGreaterThan(120_000);
    expect(DES.indexOf('**Waiting for a run:**')).toBeLessThan(DES.indexOf('## Reading the statistics'));
    expect(SIMULATION).toMatch(/des\.run[^\n]*until[\s\S]{0,300}web_macro_status/);
  });
});
