// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

type Field = { group?: unknown; advanced?: boolean; hidden?: boolean; deprecated?: boolean;
  readonly?: boolean; scope?: string; signal?: string };
const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
const source = JSON.parse(read('../schema/v1/rv-odt.json')) as {
  $defs: Record<string, { properties?: Record<string, Field> }>;
};

// Read the Inspector's literal exclusion sets without importing browser/runtime modules.
// Symbolic NodeKnowledge provenance fields cannot meet the eight-field threshold.
const helpers = read('../src/core/hmi/rv-inspector-helpers.ts');
const strings = (text: string): string[] => [...text.matchAll(/'([^']+)'/g)].map(m => m[1]);
const globalHidden = strings(helpers.match(/HIDDEN_FIELD_NAMES = new Set\(\[([^\]]*)\]/)![1]);
const perType = Object.fromEntries([...helpers.matchAll(/^\s+(\w+): new Set\(\[([^\]]*)\]/gm)]
  .map(m => [m[1], strings(m[2])]));
const visible = (type: string, name: string, field: Field): boolean =>
  // Match the production exception for the authored ST handle; count its row in every group assertion.
  !name.startsWith('_') && (!globalHidden.includes(name) || type === 'MotionFrame' && name === 'Name')
  && !perType[type]?.includes(name)
  && !field.hidden && !field.deprecated && !field.readonly && field.scope !== 'des';
// MUData is authored by the MU data work and keeps changing there: it is neither pinned here nor
// held to the completeness rules below (its list editor row carries no group on purpose of that work).
const OWNED_ELSEWHERE = new Set(['MUData']);
const groupedTypes = [
  'BlockageBudget', 'Chain', 'ComponentFault', 'ContactProfile', 'Drive', 'Drive_FestoFHPP', 'DropDetection',
  'Drive_ProfidrivePos', 'Drive_ProportionalValve', 'DriveTrain', 'DynamicAxis', 'Grip',
  'IKPath', 'IKTarget', 'KinematicJoint', 'LoadStack', 'LocomotionPolicy', 'MachiningVolume',
  'MechanismPath', 'MechanismTrajectory', 'MotionFrame', 'MotionTarget', 'Path', 'PathBlock', 'Pipe', 'ProcessingUnit',
  // plan-2793 P1 (Unit/Format) brought the eight PLC signal types to eight authored rows: Signal (Global, Comment) / Display (Unit, Format) / Data.
  'PLCInputBool', 'PLCInputFloat', 'PLCInputInt', 'PLCInputText', 'PLCOutputBool', 'PLCOutputFloat', 'PLCOutputInt', 'PLCOutputText',
  'PoseSignals', 'Pump', 'ResourceTank', 'RibbonDancer', 'RibbonPath', 'RibbonRoller', 'RibbonWinder', 'RobotIK',
  'SceneCamera', 'SceneSettings', 'Sensor', 'SignalConnector', 'SignalDisplay', 'Source', 'StorageLocations', 'StorageTransfer', 'ToolSeat', 'TransportGuided',
  'TransportSurface', 'WebMuJoCoRegion', 'WebPhysicsZone', 'WebStartLayout',
  'WebInstrument', 'WebVisibility', 'Zone',
].sort();
// plan-2669: exact inventory, separate from legacy exemptions so the new groups
// still have to pass the completeness, contiguity and minimum-row assertions.
const motionGroups: Record<string, Record<string, string>> = {
    "MotionFrame": {
      "Source": "Binding", "Name": "Binding", "OffsetPos": "Offset", "OffsetRot": "Offset"
    },
    "MotionTarget": {
      "Group": "Binding", "Frame": "Binding", "Variable": "Binding", "CoordSystem": "Binding",
      "Configuration": "Binding", "Rail": "Binding",
      "CountX": "Grid", "CountY": "Grid", "CountZ": "Grid", "Pitch": "Grid"
    }
};
const protectedGroups: Record<string, Record<string, string>> = {
    "PackPattern":  {

                    },
    "Scenario":  {

                 },
    "SignalFault":  {

                    },
    "MotionGroup":  {

                    },
    "MotionAxis":  {

                   },
    "MUDataWriter":  {
                         "Sensor":  "Trigger",
                         "Field":  "Data",
                         "Source":  "Data",
                         "TextAs":  "Data",
                         "Constant":  "Data",
                         "Pattern":  "Data",
                         "CounterStart":  "Data",
                         "TriggerOnEnter":  "Trigger",
                         "Trigger":  "Trigger",
                         "ValueText":  "Signals",
                         "ValueInt":  "Signals",
                         "ValueFloat":  "Signals",
                         "ValueBool":  "Signals",
                         "Written":  "Signals"
                     },
    "BarcodeReader":  {
                          "Sensor":  "Trigger",
                          "Field":  "Data",
                          "ReaderKind":  "Data",
                          "ReadTime":  "Data",
                          "NoReadRate":  "Data",
                          "TriggerOnEnter":  "Trigger",
                          "Trigger":  "Trigger",
                          "Busy":  "Signals",
                          "ReadOK":  "Signals",
                          "NoRead":  "Signals",
                          "DataText":  "Signals",
                          "DataInt":  "Signals",
                          "DataFloat":  "Signals",
                          "DataBool":  "Signals",
                          "ReadCount":  "Signals"
                      },
    "PLCTest":  {

                }
};
const groupsOf = (properties: Record<string, Field>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(properties).filter(([, f]) => 'group' in f).map(([n, f]) => [n, f.group]));

describe('Inspector schema group annotations', () => {
  it('preserves the exact inventory of components grouped in this phase', () => {
    const actual = Object.entries(source.$defs)
      .filter(([type, def]) => !OWNED_ELSEWHERE.has(type)
        && type !== 'MUDataWriter' && type !== 'BarcodeReader'
        && Object.values(def.properties ?? {}).some(field => 'group' in field))
      .map(([type]) => type).sort();
    expect(actual).toEqual(groupedTypes);
  });

  it('validates every supplied group label', () => {
    for (const [type, def] of Object.entries(source.$defs)) {
      if (OWNED_ELSEWHERE.has(type)) continue;
      for (const [name, field] of Object.entries(def.properties ?? {})) {
        if (!('group' in field)) continue;
        const label = field.group;
        const context = type + '.' + name;
        expect(typeof label, context).toBe('string');
        if (typeof label !== 'string') continue;
        expect(label, context).toBe(label.trim());
        expect(label.length, context).toBeGreaterThan(0);
        expect(label, context).not.toContain('&');
        expect(label.toLowerCase(), context).not.toBe('advanced');
      }
    }
  });

  it('preserves the exact group annotations of components owned by other plans', () => {
    for (const [type, groups] of Object.entries(protectedGroups)) {
      expect(source.$defs[type], type).toBeDefined();
      expect(groupsOf(source.$defs[type].properties ?? {}), type).toEqual(groups);
    }
    for (const [type, def] of Object.entries(source.$defs)) {
      if (/^(PackPattern.*|Motion.*|MC_.*)$/.test(type)) {
        expect(groupsOf(def.properties ?? {}), type).toEqual(protectedGroups[type] ?? motionGroups[type] ?? {});
      }
    }
  });

  it('fully groups eligible components, including their signal slot rows', () => {
    for (const [type, def] of Object.entries(source.$defs)) {
      const properties = def.properties ?? {};
      const rows = Object.entries(properties).filter(([name, field]) => visible(type, name, field));
      const hasGroups = Object.values(properties).some(field => 'group' in field);
      const authoredCount = rows.filter(([, field]) => !field.signal).length;
      if (OWNED_ELSEWHERE.has(type)) continue;
      if (authoredCount >= 8 && !(type in protectedGroups)) expect(hasGroups, type).toBe(true);
      if (!hasGroups) continue;
      for (const [name, field] of rows) {
        if (!field.advanced) expect(field.group, type + '.' + name).toBeTruthy();
      }
      const groups = new Set(rows.map(([, field]) => field.group).filter(group => group !== undefined));
      expect(groups.size, type).toBeGreaterThanOrEqual(2);
      expect(groups.size, type).toBeLessThanOrEqual(5);
      for (const [name, field] of Object.entries(properties)) {
        expect(field.group, type + '.' + name).not.toBe('Advanced');
        if (field.advanced) expect(field.group, type + '.' + name).toBeUndefined();
        if ('group' in field && !visible(type, name, field)) {
          expect((groups as Set<unknown>).has(field.group), type + '.' + name + ' has no visible group rows').toBe(true);
        }
      }
    }
  });

  it('keeps new groups contiguous and gives each at least two rows', () => {
    for (const [type, def] of Object.entries(source.$defs)) {
      // MUDataWriter already repeats Trigger around Data; its exact legacy order is protected above.
      if (type in protectedGroups || OWNED_ELSEWHERE.has(type)) continue;
      const counts = new Map<string, number>();
      const closed = new Set<string>();
      let previous: string | undefined;
      for (const [name, field] of Object.entries(def.properties ?? {})) {
        if (!visible(type, name, field)) continue;
        const group = typeof field.group === 'string' ? field.group : undefined;
        if (group !== previous) {
          if (group !== undefined) expect(closed.has(group), type + '.' + group).toBe(false);
          if (previous) closed.add(previous);
          previous = group;
        }
        if (group !== undefined) counts.set(group, (counts.get(group) ?? 0) + 1);
      }
      for (const [group, count] of counts) expect(count, type + '.' + group).toBeGreaterThanOrEqual(2);
    }
  });
});


it('pins exactly the approved advanced fields, each true and ungrouped', () => {
  const actual: string[] = [];
  for (const [type, def] of Object.entries(source.$defs)) {
    for (const [name, field] of Object.entries(def.properties ?? {})) {
      if (!('advanced' in field)) continue;
      expect(field.advanced, `${type}.${name}`).toBe(true);
      expect(field.group, `${type}.${name}`).toBeUndefined();
      actual.push(`${type}.${name}`);
    }
  }
  expect(actual.sort()).toEqual([
    'IKPath.DebugPath', 'IKPath.DebugBlending', 'RobotIK.DrawGizmos',
    // plan-2478 / Thomas 18.11.: existing derived RobotIK geometry belongs in Advanced.
    'RobotIK.a1', 'RobotIK.a2', 'RobotIK.b', 'RobotIK.c1', 'RobotIK.c2', 'RobotIK.c3', 'RobotIK.c4',
    'KinematicMechanism.SolverIterations', 'KinematicMechanism.Tolerance',
    'MachiningVolume.MaxSweepSubsteps', 'Fmu.Tolerance',
    'TransportSurface.DriveReference', 'WebMuJoCoRegion.ExitBandM',
  ].sort());
});
