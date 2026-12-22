// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-maintenance-step-actions.node.test.ts — a maintenance step runs its
 * actions only from its own node, so the editor must let exactly those action
 * components onto a step node (and nothing else onto any LogicStep node).
 * The action list is shared by the parser (what runs) and the editor rule
 * (what may be added); this file keeps the two in step.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import {
  MAINTENANCE_AUTHORING_GATE,
  MAINTENANCE_SET_VISIBILITY_TYPE,
  MAINTENANCE_STEP_ACTION_TYPES,
  maintenanceStepActionAddAllowed,
} from '../src/core/engine/rv-maintenance-components';
import { parseMaintenanceProcedures } from '../src/core/maintenance-parser';

const STEP = { LogicStep_MaintenanceStep: { Title: 'Open the door' } };

afterEach(() => { vi.unstubAllGlobals(); });
const release = (on: boolean): void => { vi.stubGlobal('__RV_RELEASED_GATES__', on ? [MAINTENANCE_AUTHORING_GATE] : []); };

function stepWithAllActions(): Object3D {
  const root = new Object3D();
  const proc = new Object3D();
  proc.name = 'Proc';
  proc.userData.realvirtual = { LogicStep_MaintenanceProcedure: { ProcedureName: 'P' } };
  const step = new Object3D();
  step.name = 'S1';
  const rv: Record<string, unknown> = { ...STEP };
  for (const type of MAINTENANCE_STEP_ACTION_TYPES) rv[type] = {};
  step.userData.realvirtual = rv;
  proc.add(step);
  root.add(proc);
  return root;
}

describe('maintenance step actions — editor rule', () => {
  it('every action type may be added to a plain step node', () => {
    for (const type of MAINTENANCE_STEP_ACTION_TYPES) {
      expect(maintenanceStepActionAddAllowed(STEP, type), type).toBe(true);
    }
  });

  it('a second action of the same type (deduplicated `_N` key) is allowed too', () => {
    const rv = { ...STEP, LogicStep_SetSignalBool: {}, LogicStep_SetSignalBool_1: {} };
    expect(maintenanceStepActionAddAllowed(rv, 'LogicStep_SetSignalBool')).toBe(true);
  });

  it('non-action types stay refused on a step node', () => {
    for (const type of ['LogicStep_Arrow', 'LogicStep_MaintenanceStep', 'LogicStep_Delay', 'Drive', 'Sensor']) {
      expect(maintenanceStepActionAddAllowed(STEP, type), type).toBe(false);
    }
  });

  it('other LogicStep nodes stay closed', () => {
    expect(maintenanceStepActionAddAllowed({ LogicStep_SetSignalBool: {} }, 'LogicStep_SetSignalBool')).toBe(false);
    expect(maintenanceStepActionAddAllowed({ LogicStep_MaintenanceProcedure: {} }, 'LogicStep_SetSignalBool')).toBe(false);
    expect(maintenanceStepActionAddAllowed({ ...STEP, LogicStep_Delay: {} }, 'LogicStep_SetSignalBool')).toBe(false);
    expect(maintenanceStepActionAddAllowed(null, 'LogicStep_SetSignalBool')).toBe(false);
  });

  it('SetVisibility is a step action (plan-2572)', () => {
    expect(MAINTENANCE_STEP_ACTION_TYPES).toContain(MAINTENANCE_SET_VISIBILITY_TYPE);
    expect(maintenanceStepActionAddAllowed(STEP, MAINTENANCE_SET_VISIBILITY_TYPE)).toBe(true);
  });

  it('every type the rule admits is run by the parser as an action of that step (gate open)', () => {
    release(true);
    const [p] = parseMaintenanceProcedures(stepWithAllActions());
    expect(p.steps[0].actions).toHaveLength(MAINTENANCE_STEP_ACTION_TYPES.length);
    expect(p.steps[0].actions.map((a) => `LogicStep_${a.type}`)).toEqual([...MAINTENANCE_STEP_ACTION_TYPES]);
    expect(p.warnings).toEqual([]);
  });

  it('gate closed: SetVisibility stays out of the actions and is warned "not executed in this build"', () => {
    release(false);
    const [p] = parseMaintenanceProcedures(stepWithAllActions());
    const types = p.steps[0].actions.map((a) => `LogicStep_${a.type}`);
    expect(types).toEqual(MAINTENANCE_STEP_ACTION_TYPES.filter((t) => t !== MAINTENANCE_SET_VISIBILITY_TYPE));
    expect(p.warnings).toEqual([`Procedure "P", step "S1": ${MAINTENANCE_SET_VISIBILITY_TYPE} is not executed in this build`]);
  });
});

describe('LogicStep_SetVisibility — Add Component listing behind the release gate (plan-2572)', () => {
  it.each([false, true])('listed as authorable only when maintenance.authoringTools is released (released=%s)', async (on) => {
    vi.resetModules();
    release(on);
    const registry = await import('../src/core/engine/rv-component-registry');
    await import('../src/core/engine/rv-maintenance-components');
    // The schema (and with it the bake role of Targets) is registered in every build.
    expect(registry.getRegisteredSchema(MAINTENANCE_SET_VISIBILITY_TYPE)).toBeDefined();
    expect(registry.getTypesWithCapability('authorable').includes(MAINTENANCE_SET_VISIBILITY_TYPE)).toBe(on);
    // The other maintenance types stay authorable either way.
    expect(registry.getTypesWithCapability('authorable')).toContain('LogicStep_SetTransparency');
  });
});
