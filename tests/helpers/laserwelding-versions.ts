// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Laser Welding Assembly Station — the two model versions the equivalence tests run against
 * (plan-2324 Phase 3).
 *
 * V1 drives its nine handling axes with pneumatic-style Drive_Cylinder (HomePos / WorkPos command
 * outputs) and its four belts with Drive_Simple (Plus / Minus). V2 (the Motion model, derived once from V1
 * by the now archived `build-motion-v2.mjs`; the committed GLB is the source) drives the same 13 drives with Drive_FollowPosition fed by PLCopen
 * MC_ blocks of the station ST (`<prefix>_SetPos` setpoint, `<prefix>_ActPos` feedback); the end
 * positions InHome / InWork keep their V1 tag names and are derived from the drive position.
 *
 * This file is pure data + pure helpers: it imports nothing from the private tier, so the plain
 * (public) typecheck can read it.
 */

export const V1_MODEL = '/private-assets/LaserWeldingAssemblyStation/LaserWeldingAssemblyStation.glb';
export const V2_MODEL = '/private-assets/LaserWeldingAssemblyStation/LaserWeldingAssemblyStation-Motion.glb';

export interface LaserweldingVersion {
  id: 'V1' | 'V2';
  model: string;
  /** True for the Motion model (PLCopen axes, Drive_FollowPosition). */
  motion: boolean;
}

export const VERSIONS: readonly LaserweldingVersion[] = [
  { id: 'V1', model: V1_MODEL, motion: false },
  { id: 'V2', model: V2_MODEL, motion: true },
];

/** A converted servo handling axis: V1 HomePos/WorkPos <-> V2 `<prefix>_SetPos` with the same stroke. */
export interface ServoAxis {
  /** Axis (MotionGroup) / drive name in the model. */
  name: string;
  /** Signal-name prefix: `<prefix>_HomePos|WorkPos|InHome|InWork` (V1) and `<prefix>_SetPos|ActPos` (V2). */
  prefix: string;
  /** Home / work / start position of the drive, mm (the oriented V1 cylinder end points). */
  home: number;
  work: number;
  start: number;
  /** Name of the ST program that owns the axis (MC handles `pw<name>` ...). */
  program: string;
}

/** The nine servo axes (plan-2324 decision log; table of codex-phase1-result.md). */
export const SERVO_AXES: readonly ServoAxis[] = [
  { name: 'Lift01', prefix: 'FG_TS_Lift01_Y_Lift', home: -350, work: 0, start: 0, program: 'Lift01' },
  { name: 'Lift02', prefix: 'FG_TS_Lift02_Y_Lift', home: -350, work: 0, start: 0, program: 'Lift02' },
  { name: 'FG03_X1', prefix: 'FG03_Y_AxisY1', home: 0, work: 50, start: 0, program: 'Station03' },
  { name: 'FG03_Y1', prefix: 'FG03_Y_AxisX1', home: -67, work: 8, start: -67, program: 'Station03' },
  { name: 'FG03_X2', prefix: 'FG03_Y_AxisX2', home: 0, work: 80, start: 0, program: 'Station03' },
  { name: 'FG03_Y2', prefix: 'FG03_Y_AxisY2', home: 0, work: -92, start: 0, program: 'Station03' },
  { name: 'FG04_AxisZ', prefix: 'FG04_Y_AxisZ', home: 0, work: -42, start: 0, program: 'Station04' },
  { name: 'FG05_X', prefix: 'FG05_Y_AxisX', home: 0, work: 150, start: 0, program: 'Station05' },
  { name: 'FG05_Z1', prefix: 'FG05_Y_AxisZ1', home: 0, work: -67, start: 0, program: 'Station05' },
];

/** A converted belt: V1 Plus/Minus command outputs <-> V2 `<name>_SetPos` (integrated velocity). */
export interface BeltAxis {
  name: string;
  /** V1 command outputs (`<v1>_Plus` / `<v1>_Minus`). */
  v1: string;
  /** Belt velocity of V1 jogging, mm/s (also the V2 MC_MoveVelocity velocity). */
  speed: number;
  program: string;
}

export const BELTS: readonly BeltAxis[] = [
  { name: 'Belt_Main', v1: 'FG_TS_Transport02_M_Conveyor', speed: 200, program: 'Transport' },
  { name: 'Belt_Return', v1: 'FG_TS_Transport01_M_Conveyor', speed: 200, program: 'Transport' },
  { name: 'Belt_Lift01', v1: 'FG_TS_Lift01_M_Conveyor', speed: 200, program: 'Lift01' },
  { name: 'Belt_Lift02', v1: 'FG_TS_Lift02_M_Conveyor', speed: 500, program: 'Lift02' },
];

export const servoAxis = (name: string): ServoAxis => {
  const a = SERVO_AXES.find((x) => x.name === name || x.prefix === name);
  if (!a) throw new Error(`unknown servo axis ${name}`);
  return a;
};
export const beltAxis = (name: string): BeltAxis => {
  const b = BELTS.find((x) => x.name === name);
  if (!b) throw new Error(`unknown belt ${name}`);
  return b;
};

/** V1 outputs that V2 no longer writes: the converted axes' HomePos/WorkPos and the belt Plus/Minus. */
export function isConvertedCommand(signal: string): boolean {
  for (const a of SERVO_AXES) if (signal === `${a.prefix}_HomePos` || signal === `${a.prefix}_WorkPos`) return true;
  for (const b of BELTS) if (signal === `${b.v1}_Plus` || signal === `${b.v1}_Minus`) return true;
  return false;
}

/** A plain glTF JSON chunk of a GLB (node list only). */
export interface GltfNode { name?: string; extras?: { realvirtual?: Record<string, Record<string, unknown>> } }

/** The glTF JSON chunk of a GLB. */
export function gltfNodes(bytes: ArrayBuffer): GltfNode[] {
  const view = new DataView(bytes);
  const len = view.getUint32(12, true);
  return (JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, len))) as { nodes?: GltfNode[] }).nodes ?? [];
}

/** Names of all PLC signals of one direction/type declared in a GLB's nodes. */
export function plcSignalNames(nodes: readonly GltfNode[], type: 'PLCOutputBool' | 'PLCInputBool'): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    const data = n.extras?.realvirtual?.[type];
    if (data) out.push(String(data.Name ?? n.name));
  }
  return out.sort();
}

/** Event-group key of a signal: one group per station/unit, so parallel units may interleave freely. */
export function eventGroup(signal: string): string {
  const ts = /^(FG_TS_[A-Za-z]+\d+)_/.exec(signal);
  if (ts) return ts[1];
  const fg = /^(FG\d+)_/.exec(signal);
  if (fg) return fg[1];
  return 'plant'; // SIM_*, BT*, SignalTower*, E-stop lamps
}

/**
 * Reset / first-tick seam (plan-2324 F4b/F7): after a simulation reset every converted drive stands at
 * its start position AND — in V2 — so does its follower setpoint `<prefix>_SetPos` / `<name>_SetPos`;
 * a stale setpoint makes the first tick after the reset jump the drive to the old target.
 * Returns the deviations (empty = jump-free).
 */
export function convertedStartDeviations(
  driveOf: (name: string) => { currentPosition: number },
  signal: (name: string) => unknown,
  checkSetpoints: boolean,
  tolerance = 1e-9,
): string[] {
  const out: string[] = [];
  const rows: { name: string; setpoint: string; start: number }[] = [
    ...SERVO_AXES.map((a) => ({ name: a.name, setpoint: `${a.prefix}_SetPos`, start: a.start })),
    ...BELTS.map((b) => ({ name: b.name, setpoint: `${b.name}_SetPos`, start: 0 })),
  ];
  for (const r of rows) {
    const pos = driveOf(r.name).currentPosition;
    if (Math.abs(pos - r.start) > tolerance) out.push(`${r.name}: drive position ${pos} != start ${r.start}`);
    if (checkSetpoints) {
      const sp = Number(signal(r.setpoint));
      if (!(Math.abs(sp - r.start) <= tolerance)) out.push(`${r.name}: setpoint ${r.setpoint} = ${sp} != start ${r.start} (the first tick would jump the drive)`);
    }
  }
  return out;
}

/**
 * Scene path (from the scene root) of the node a `ComponentReference` in a GLB names: the legacy `path`
 * form, or the plan-769 address form `#<NodeId>` every web-editor save writes (V1 since 2026-11-12).
 */
export function referencePathIn(
  json: { nodes: Array<{ name?: string; children?: number[]; extras?: { realvirtual?: Record<string, unknown> } }> },
  ref: { path?: string; address?: string } | null | undefined,
): string | undefined {
  if (!ref) return undefined;
  if (typeof ref.path === 'string') return ref.path;
  if (typeof ref.address !== 'string' || !ref.address.startsWith('#')) return undefined;
  const id = ref.address.slice(1);
  const parent = new Array<number>(json.nodes.length).fill(-1);
  json.nodes.forEach((n, i) => (n.children ?? []).forEach((c) => { parent[c] = i; }));
  let i = json.nodes.findIndex((n) => n.extras?.realvirtual?.NodeId === id);
  if (i < 0) return undefined;
  const parts: string[] = [];
  while (i >= 0) { parts.unshift(json.nodes[i].name ?? ''); i = parent[i]; }
  return parts.join('/');
}