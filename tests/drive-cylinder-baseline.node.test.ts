// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * drive-cylinder-baseline.node.test.ts — plan-2590 review (bit-identity guard).
 *
 * The behaviour-modifier hooks of plan-2590 must leave a Drive_Cylinder WITHOUT
 * a modifier bit-identical to the code before them. This test drives every mode
 * (Legacy two-bit / one-bit / inverted, DoubleActing, SingleActingPositive,
 * SingleActingNegative, each with and without `Enable`) through a fixed stimulus
 * script with simulation resets and records, per fixed step, the pose, the speed
 * and every feedback signal, plus the ordered feedback write trace. It compares
 * that trace with a checked-in baseline that was RECORDED FROM THE origin/main
 * CYLINDER (before plan-2590), not with a second instance of the new code.
 *
 * Node suite (`npm run test:node`): the cylinder, its drive and the signal store
 * need no WebGL (same as tests/des/drive-run-state-snapshot.node.test.ts), and
 * the fixture is read and written with node:fs.
 *
 * Writing the baseline (only against the pre-plan-2590 cylinder; Windows cmd):
 *   git checkout origin/main -- src/core/engine/rv-drive-cylinder.ts
 *   set RV_WRITE_CYLINDER_BASELINE=1 (or rv-remote-run --env RV_WRITE_CYLINDER_BASELINE=1)
 *   npm run test:node -- tests/drive-cylinder-baseline.node.test.ts
 *   git checkout HEAD -- src/core/engine/rv-drive-cylinder.ts
 * The test imports nothing that origin/main lacks; the modifier part below is
 * loaded through `import.meta.glob`, so it is simply absent there.
 */

import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Object3D } from 'three';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { RVDriveCylinder, type DriveCylinderMode } from '../src/core/engine/rv-drive-cylinder';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { EventEmitter } from '../src/core/rv-events';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';

const FIXTURE = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/drive-cylinder-baseline.json');
const WRITE = process.env.RV_WRITE_CYLINDER_BASELINE === '1';
const DT = 1 / 60;

/** Present on the plan-2590 code only; `{}` on origin/main. */
const modifierModules = import.meta.glob('../src/core/engine/rv-behavior-modifier-facade.ts');

type Action = Partial<Record<'out' | 'in' | 'enable', boolean>> | 'reset';
/** [frames to run, action applied before them]. */
type Step = readonly [number, Action | null];

const SCRIPT: readonly Step[] = [
  [30, null],
  [40, { out: true }],
  [20, { out: false }],
  [40, { in: true }],
  [10, { in: false }],
  [10, { out: true }],          // mid-stroke …
  [20, { enable: false }],      // … hold
  [40, { enable: true }],
  [20, { out: true, in: true }],
  [30, { out: false, in: false }],
  [5, { out: true }],
  [40, 'reset'],                // reset while Out is still on
  [25, { out: false }],
  [5, { in: true }],
  [30, 'reset'],
  [20, { enable: false }],
  [5, { out: true }],
  [30, 'reset'],                // reset while disabled
  [40, { enable: true }],
];

interface Case {
  readonly mode: DriveCylinderMode;
  readonly oneBit?: boolean;
  readonly invert?: boolean;
  readonly withEnable: boolean;
}

const CASES: Record<string, Case> = {};
for (const withEnable of [false, true]) {
  const suffix = withEnable ? '+Enable' : '';
  CASES[`Legacy${suffix}`] = { mode: 'Legacy', withEnable };
  CASES[`Legacy-OneBit${suffix}`] = { mode: 'Legacy', oneBit: true, withEnable };
  CASES[`Legacy-OneBit-Invert${suffix}`] = { mode: 'Legacy', oneBit: true, invert: true, withEnable };
  CASES[`DoubleActing${suffix}`] = { mode: 'DoubleActing', withEnable };
  CASES[`SingleActingPositive${suffix}`] = { mode: 'SingleActingPositive', withEnable };
  CASES[`SingleActingNegative${suffix}`] = { mode: 'SingleActingNegative', withEnable };
}

const FEEDBACK = ['IsOut', 'IsIn', 'IsMax', 'IsMin', 'IsMovingOut', 'IsMovingIn'] as const;

interface Trace {
  /** Per fixed step: [position, currentSpeed, targetSpeed, isRunning, ...feedback as 0/1]. */
  frames: number[][];
  /** Ordered feedback notifications `<step>:<slot>=<value>`. */
  writes: string[];
}

interface Rig {
  cyl: RVDriveCylinder;
  drive: RVDrive;
  run(): Trace;
}

function build(c: Case): Rig {
  const store = new SignalStore();
  const sig = (slot: string) => `Cyl/${slot}`;
  store.register(sig('Out'), sig('Out'), false, 'PLCOutputBool');
  store.register(sig('In'), sig('In'), false, 'PLCOutputBool');
  store.register(sig('Enable'), sig('Enable'), true, 'PLCOutputBool');
  for (const slot of FEEDBACK) store.register(sig(slot), sig(slot), false, 'PLCInputBool');
  const registry = new NodeRegistry();
  const node = new Object3D();
  node.name = 'CylAxis';
  const drive = new RVDrive(node);
  drive.Direction = DriveDirection.LinearX;
  drive.TargetSpeed = 100;
  drive.UseAcceleration = false;
  drive.UseLimits = false;
  drive.initDrive();
  registry.register('Drive', NodeRegistry.computeNodePath(node), drive);
  const cyl = new RVDriveCylinder(node);
  cyl.MinPos = 0;
  cyl.MaxPos = 100;
  cyl.TimeOut = 0.5;
  cyl.TimeIn = 0.8;
  cyl.Mode = c.mode;
  cyl.OneBitCylinder = c.oneBit ?? false;
  cyl.InvertOutputLogic = c.invert ?? false;
  cyl.Out = sig('Out');
  cyl.In = sig('In');
  if (c.withEnable) cyl.Enable = sig('Enable');
  cyl.IsOut = sig('IsOut'); cyl.IsIn = sig('IsIn'); cyl.IsMax = sig('IsMax'); cyl.IsMin = sig('IsMin');
  cyl.IsMovingOut = sig('IsMovingOut'); cyl.IsMovingIn = sig('IsMovingIn');
  const reapply = new SignalReapplyRegistry();
  const events = new EventEmitter<Record<string, unknown>>();
  cyl.init({ registry, signalStore: store, reapply, events } as unknown as ComponentContext);

  const run = (): Trace => {
    const trace: Trace = { frames: [], writes: [] };
    let step = 0;
    const unsubs = FEEDBACK.map(slot => store.subscribe(store.nameForPath(sig(slot)) ?? sig(slot),
      value => { trace.writes.push(`${step}:${slot}=${String(value)}`); }));
    const record = () => {
      trace.frames.push([
        drive.currentPosition, drive.currentSpeed, drive.targetSpeed, drive.isRunning ? 1 : 0,
        ...FEEDBACK.map(slot => (store.getBoolByPath(sig(slot)) ? 1 : 0)),
      ]);
    };
    for (const [frames, action] of SCRIPT) {
      if (action === 'reset') {
        drive.reset();
        cyl.resetRunState();
        events.emit('simulation-start', undefined);
        reapply.reapplyAll();
      } else if (action) {
        if (action.out !== undefined) store.setByPath(sig('Out'), action.out);
        if (action.in !== undefined) store.setByPath(sig('In'), action.in);
        if (action.enable !== undefined && c.withEnable) store.setByPath(sig('Enable'), action.enable);
      }
      record();
      for (let i = 0; i < frames; i++) { drive.update(DT); step++; record(); }
    }
    for (const off of unsubs) off();
    cyl.dispose();
    return trace;
  };
  return { cyl, drive, run };
}

function recordAll(touch?: (cyl: RVDriveCylinder) => void): Record<string, Trace> {
  const out: Record<string, Trace> = {};
  for (const [name, c] of Object.entries(CASES)) {
    const rig = build(c);
    touch?.(rig.cyl);
    out[name] = rig.run();
  }
  return out;
}

function readBaseline(): { cases: Record<string, Trace> } {
  expect(existsSync(FIXTURE), `missing ${FIXTURE}: record it from the origin/main cylinder (see file header)`).toBe(true);
  return JSON.parse(readFileSync(FIXTURE, 'utf8')) as { cases: Record<string, Trace> };
}

describe('Drive_Cylinder bit-identity against the origin/main baseline (plan-2590)', () => {
  it('every mode, with and without Enable and across resets, matches the recorded baseline', () => {
    const traces = recordAll();
    if (WRITE) {
      mkdirSync(dirname(FIXTURE), { recursive: true });
      const body = Object.entries(traces).map(([name, trace]) => `    ${JSON.stringify(name)}: ${JSON.stringify(trace)}`).join(',\n');
      writeFileSync(FIXTURE, `{\n  "source": "Drive_Cylinder of origin/main before plan-2590; regenerate only from that code",\n  "cases": {\n${body}\n  }\n}\n`);
      return;
    }
    const baseline = readBaseline();
    expect(Object.keys(baseline.cases).sort()).toEqual(Object.keys(CASES).sort());
    for (const name of Object.keys(CASES)) {
      expect(traces[name].frames, `${name}: frames`).toEqual(baseline.cases[name].frames);
      expect(traces[name].writes, `${name}: writes`).toEqual(baseline.cases[name].writes);
    }
  });

  it('a modifier that was applied, replaced and removed (and a released capability) leaves the baseline unchanged', async () => {
    if (WRITE) return;
    const loader = Object.values(modifierModules)[0];
    expect(loader, 'the plan-2590 modifier module exists on this branch').toBeDefined();
    const { createBehaviorModifierCapability } = await loader() as typeof import('../src/core/engine/rv-behavior-modifier-facade');
    const capability = createBehaviorModifierCapability();
    const released = createBehaviorModifierCapability();
    const slots = <T,>(value: T) => ({ IsMax: value, IsMin: value, IsOut: value, IsIn: value });
    const traces = recordAll(cyl => {
      expect(capability.apply(cyl, {
        speedFactorOut: 0.5, speedFactorIn: 0.5, coilGateOut: true, coilGateIn: false, freezeValve: false,
        slotOffsetMm: slots<number | null>(null), slotGate: { ...slots(false), IsMin: true },
      })).toBe(true);
      capability.apply(cyl, {
        speedFactorOut: 1, speedFactorIn: 1, coilGateOut: false, coilGateIn: false, freezeValve: true,
        slotOffsetMm: { ...slots<number | null>(null), IsMax: -1000 }, slotGate: slots(false),
      });
      capability.apply(cyl, null);
      // A plugin teardown of a capability that applied and removed a modifier touches nothing.
      released.apply(cyl, { speedFactorOut: 2, speedFactorIn: 2, coilGateOut: false, coilGateIn: false, freezeValve: false, slotOffsetMm: slots<number | null>(null), slotGate: slots(false) });
      released.clearAll();
      capability.clearAll();
    });
    const baseline = readBaseline();
    for (const name of Object.keys(CASES)) {
      expect(traces[name].frames, `${name}: frames`).toEqual(baseline.cases[name].frames);
      expect(traces[name].writes, `${name}: writes`).toEqual(baseline.cases[name].writes);
    }
  });

  it('a disposed cylinder refuses a modifier and the capability forgets it', async () => {
    if (WRITE) return;
    const loader = Object.values(modifierModules)[0];
    const { createBehaviorModifierCapability } = await loader() as typeof import('../src/core/engine/rv-behavior-modifier-facade');
    const capability = createBehaviorModifierCapability();
    const rig = build(CASES.SingleActingNegative);
    const gate = { IsMax: false, IsMin: false, IsOut: false, IsIn: false };
    const offsets = { IsMax: null, IsMin: null, IsOut: null, IsIn: null };
    const modifier = { speedFactorOut: 1, speedFactorIn: 1, coilGateOut: true, coilGateIn: false, freezeValve: false, slotOffsetMm: offsets, slotGate: gate };
    expect(capability.apply(rig.cyl, modifier)).toBe(true);
    expect(rig.cyl.activeModifier).toBe(modifier);
    rig.cyl.dispose();
    expect(rig.cyl.activeModifier).toBeNull();
    expect(capability.apply(rig.cyl, modifier)).toBe(false);
    expect(rig.cyl.activeModifier).toBeNull();
    expect(capability.apply({}, null)).toBe(false);
    capability.clearAll(); // nothing left to release; must not reach the disposed instance
    expect(rig.cyl.activeModifier).toBeNull();
  });
});
