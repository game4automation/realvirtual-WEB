// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2316 Phase A2 (spike): the rod world shared by the Node spikes (S8, S9) and the browser
// page (S8b). Same reads and writes as the `World` class inside rod-attach.node.test.ts, without
// vitest and without Node imports, and usable on a model compiled from MJCF text OR from an mjSpec.
// M2: every heap read is copied immediately; no TypedArray view survives a call.
import type { MjData, MjModel } from '@mujoco/mujoco';
import { buildRodModel, type RodOptions } from './rod-model';

export type MuJoCo = Awaited<ReturnType<typeof import('@mujoco/mujoco')['default']>>;

/** What the world needs to know about a compiled rod, independent of how it was built. */
export interface RodLayout {
  vertexNames: string[];
  anchors: { name: string; weld: string; vertex: number; fingers: string[] }[];
  radius: number;
  timestep: number;
}

const copy = (values: ArrayLike<number>): number[] => Array.from(values);
const xyz = (values: number[], id: number) => values.slice(3 * id, 3 * id + 3);
export const distance = (a: number[], b: number[]) => Math.hypot(...a.map((x, i) => x - b[i]));

function multiplyQuat(a: number[], b: number[]) {
  return [a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0]];
}

export class RodWorld {
  data: MjData;
  bodies: number[] = [];
  flex = -1;
  anchors: { body: number; mocap: number; weld: number; vertex: number; fingers: number[] }[] = [];
  eqStride = 12;
  private disposed = false;

  /** Takes ownership of `model` (deleted in dispose). */
  constructor(readonly mj: MuJoCo, public model: MjModel, readonly layout: RodLayout) {
    try { this.data = new mj.MjData(model); }
    catch (error) { model.delete(); throw error; }
    try { this.bind(); this.forward(); }
    catch (error) { this.dispose(); throw error; }
  }

  static fromXml(mj: MuJoCo, options: RodOptions = {}) {
    const rod = buildRodModel(options);
    const vfs = new mj.MjVFS();
    let model: MjModel;
    try { model = mj.MjModel.from_xml_string(rod.xml, vfs); }
    finally { vfs.delete(); }
    return new RodWorld(mj, model, rod);
  }

  private find(kind: 'body' | 'equality' | 'flex', name: string) {
    const types = { body: this.mj.mjtObj.mjOBJ_BODY, equality: this.mj.mjtObj.mjOBJ_EQUALITY, flex: this.mj.mjtObj.mjOBJ_FLEX };
    const id = this.mj.mj_name2id(this.model, types[kind].value, name);
    if (id < 0) throw new Error(`Missing ${kind}: ${name}`);
    return id;
  }

  /** Resolves every id by name on the CURRENT model (again after a recompile). */
  bind() {
    this.flex = this.find('flex', 'cable');
    this.bodies = this.layout.vertexNames.map(n => this.find('body', n));
    const mocaps = copy(this.model.body_mocapid);
    this.anchors = this.layout.anchors.map(a => {
      const body = this.find('body', a.name);
      return { body, mocap: mocaps[body], weld: this.find('equality', a.weld), vertex: a.vertex,
        fingers: a.fingers.map(n => mocaps[this.find('body', n)]) };
    });
    this.eqStride = copy(this.model.eq_data).length / this.model.neq;
    if (this.eqStride !== 12) throw new Error(`Unexpected eq_data stride ${this.eqStride}`);
  }

  /**
   * Swaps in a freshly compiled model and carries the complete integration state over
   * (time, qpos, qvel, warmstart, eq_active, mocap poses). This is the "recompile" the JS
   * binding makes possible: `mj_recompile` itself is not bound in @mujoco/mujoco 4.0.1.
   * Runtime weld relposes live in `model.eq_data` and are copied too. Returns false (and
   * keeps the old model) when the state layout differs.
   */
  swapModel(next: MjModel): { kept: boolean; reason?: string } {
    const sig = this.mj.mjtState.mjSTATE_INTEGRATION.value;
    const size = this.mj.mj_stateSize(this.model, sig);
    if (this.mj.mj_stateSize(next, sig) !== size || next.neq !== this.model.neq) {
      next.delete();
      return { kept: false, reason: 'state layout differs' };
    }
    // S9 finding: mj_getState into a plain JS Float64Array silently corrupts the WASM memory once
    // the state is large (243 doubles fine, 905 broke the XML schema tables: every later
    // from_xml_string failed with "unrecognized attribute"). A heap-backed DoubleBuffer is safe;
    // mj_setState takes a plain number[] (it rejects a DoubleBuffer).
    const buffer = new this.mj.DoubleBuffer(size);
    let state: number[];
    try {
      this.mj.mj_getState(this.model, this.data, buffer, sig);
      state = copy(buffer.GetView() as ArrayLike<number>);
    } finally { buffer.delete(); }
    const eqData = copy(this.model.eq_data);
    const nextData = new this.mj.MjData(next);
    this.mj.mj_setState(next, nextData, state, sig);
    next.eq_data.set(eqData);
    this.data.delete();
    this.model.delete();
    this.model = next;
    this.data = nextData;
    this.bind();
    this.forward();
    return { kept: true };
  }

  forward() { this.mj.mj_forward(this.model, this.data); }
  positions() {
    const all = copy(this.data.xpos);
    return this.bodies.flatMap(id => xyz(all, id));
  }
  vertex(index: number) { return xyz(this.positions(), index); }
  moveMocap(id: number, position: number[]) { this.data.mocap_pos.set(position, 3 * id); }
  moveAnchor(k: number, position: number[]) { this.moveMocap(this.anchors[k].mocap, position); }
  anchor(k: number) { return xyz(copy(this.data.mocap_pos), this.anchors[k].mocap); }
  velocities() { return copy(this.data.qvel); }
  /** Size of the WASM linear memory in bytes (it only ever grows). */
  heapBytes() { return (this.data.qpos as unknown as { buffer: ArrayBuffer }).buffer.byteLength; }

  /** Runtime grip, as measured in Phase A S2: relpose from the current offset, then eq_active. */
  attach(k: number) {
    this.forward();
    const a = this.anchors[k];
    const p = this.vertex(a.vertex);
    const quats = copy(this.data.xquat);
    const q = quats.slice(4 * this.bodies[a.vertex], 4 * this.bodies[a.vertex] + 4);
    this.moveAnchor(k, p);
    this.data.mocap_quat.set(q, 4 * a.mocap);
    this.forward();
    const positions = copy(this.data.xpos);
    const rotations = copy(this.data.xmat);
    const currentQuats = copy(this.data.xquat);
    const offset = xyz(positions, this.bodies[a.vertex]).map((v, i) => v - positions[3 * a.body + i]);
    const r = rotations.slice(9 * a.body, 9 * a.body + 9);
    const relativePos = [0, 1, 2].map(i => r[i] * offset[0] + r[3 + i] * offset[1] + r[6 + i] * offset[2]);
    const qa = currentQuats.slice(4 * a.body, 4 * a.body + 4);
    const qb = currentQuats.slice(4 * this.bodies[a.vertex], 4 * this.bodies[a.vertex] + 4);
    const relativeQuat = multiplyQuat([qa[0], -qa[1], -qa[2], -qa[3]], qb);
    this.model.eq_data.set([0, 0, 0, ...relativePos, ...relativeQuat], this.eqStride * a.weld);
    this.data.eq_active[a.weld] = 1;
    this.forward();
  }

  maxSpeedMmS() {
    const velocity = copy(this.data.qvel);
    const addresses = copy(this.model.body_dofadr);
    return 1000 * Math.max(...this.bodies.map(body =>
      Math.hypot(...velocity.slice(addresses[body], addresses[body] + 3))));
  }

  /** One mj_step; returns its cost in ms. Throws on a time reset or a non-finite state. */
  step() {
    const time = this.data.time;
    const start = performance.now();
    this.mj.mj_step(this.model, this.data);
    const cost = performance.now() - start;
    if (Math.abs(this.data.time - time - this.layout.timestep) > 1e-8) {
      throw new Error('MuJoCo reset time during step (unstable state)');
    }
    return cost;
  }
  /** Positions at the new time; throws when anything is non-finite. */
  snapshot() {
    this.forward();
    const p = this.positions();
    if (![...copy(this.data.qpos), ...copy(this.data.qvel), ...p].every(Number.isFinite)) {
      throw new Error('Non-finite rod state');
    }
    return p;
  }
  settle(seconds: number) {
    for (let i = 0; i < Math.round(seconds / this.layout.timestep); i++) { this.step(); }
    this.snapshot();
  }

  polylineMm(p = this.positions()) {
    let sum = 0;
    for (let i = 1; i < this.bodies.length; i++) sum += 1000 * distance(xyz(p, i), xyz(p, i - 1));
    return sum;
  }
  maxGapMm(p = this.positions()) {
    return 1000 * Math.max(...this.anchors.map((a, k) => distance(xyz(p, a.vertex), this.anchor(k))));
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.data?.delete();
    this.model.delete();
  }
}
