// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2316 Phase A2, S9 (spike): the rope of rod-model.ts built through the mjSpec JS binding of
// @mujoco/mujoco 4.0.1 instead of MJCF text. Same options, same names, same solver settings, so the
// two backends can be compared number by number. Every detour the binding forces is recorded in
// `notes` (they are the "API gaps" table of the plan).
import type { MjModel, MjSpec, MjsEquality, MjsFlex } from '@mujoco/mujoco';
import { stiffnessMapping, type RodOptions } from './rod-model';
import type { MuJoCo, RodLayout } from './rod-world';

export interface SpecRope {
  spec: MjSpec;
  flex: MjsFlex;
  edge: MjsEquality | undefined;
  layout: RodLayout;
  notes: string[];
  compile(): MjModel;
  dispose(): void;
}

export function buildRopeSpec(mj: MuJoCo, options: RodOptions = {}): SpecRope {
  const notes: string[] = [];
  const id = options.id ?? 'spike';
  const radius = (options.radiusMm ?? 6) / 1000;
  const tableTop = (options.tableTopMm ?? 20) / 1000;
  const segments = options.segments ?? 40;
  const length = (options.lengthMm ?? 1000) / 1000;
  const z = options.heightMm === undefined ? tableTop + radius : options.heightMm / 1000;
  const timestep = options.timestep ?? 0.002;
  if (options.vertices) throw new Error('mjs_makeFlex takes no point list: a free rest shape cannot be built (API gap)');
  const material = stiffnessMapping(options.bendStiffness, options.twistStiffness, options.damping);
  const points = options.points ?? [{ vertex: 0 }, { vertex: segments }];
  const vertexNames = Array.from({ length: segments + 1 }, (_, i) => `cable_${i}`);
  const x = (i: number) => -length / 2 + length * i / segments;

  // `new mj.MjSpec()` is not bound (only the copy constructor): an empty spec comes from the parser.
  const spec = mj.parseXMLString('<mujoco model="phase_a2_spec_rope"/>');
  notes.push('new MjSpec() not bound: empty spec only via parseXMLString("<mujoco/>")');
  const vfs = new mj.MjVFS();
  const def = mj.mjs_getSpecDefault(spec)!;
  notes.push('nullable "default" arguments reject null: mjs_getSpecDefault(spec) must be passed');
  spec.option.timestep = timestep;
  spec.option.integrator = mj.mjtIntegrator.mjINT_DISCRETE.value;
  const world = mj.mjs_findBody(spec, 'world')!;
  // The text writer wraps everything in <frame name="root">; kept flat here (mjs_addFrame needs a
  // parent frame handle, the flex bodies go to the body passed to mjs_makeFlex either way).

  if (options.table !== false) {
    const g = mj.mjs_addGeom(world, def)!;
    mj.mjs_setName(g.element, 'table');
    g.type = mj.mjtGeom.mjGEOM_BOX;
    g.size.set([2, 2, 0.02]);
    g.pos.set([0, 0, tableTop - 0.02]);
    g.friction.set([1, 0.005, 0.0001]);
  }

  // type "direct" has no point/element parameters in mjs_makeFlex: only the generated shapes exist.
  // A straight rope is a 1D grid; `pos` is the grid centre. dof/file reject null ("" works).
  const flex = mj.mjs_makeFlex(world, 'cable', 'grid', 1, '', [segments + 1, 1, 1], [0, 0, 0],
    [length / segments, length / segments, length / segments], [1, 1, 1], radius, options.massKg ?? 0.3, 0,
    1 /* edge equality */, 0, 0, 0, [0, 0, z], [1, 0, 0, 0], [0, 0, 0], '', vfs);
  if (!flex) { const error = mj.mjs_getError(spec); vfs.delete(); spec.delete(); throw new Error(`mjs_makeFlex failed: ${error}`); }
  notes.push('mjs_makeFlex: type "direct" takes no points/elements, so only grid/box/... shapes; nullable strings (dof, file) reject null');
  flex.young = material.young;
  flex.shear = material.shear;
  flex.damping = material.damping;
  flex.condim = options.condim ?? 3;
  flex.friction.set(options.friction ?? [1, 0.005, 0.0001]);
  flex.margin = (options.marginMm ?? 0) / 1000;
  const self = { none: 'mjFLEXSELF_NONE', narrow: 'mjFLEXSELF_NARROW', bvh: 'mjFLEXSELF_BVH', sap: 'mjFLEXSELF_SAP', auto: 'mjFLEXSELF_AUTO' } as const;
  flex.selfcollide = mj.mjtFlexSelf[self[options.selfcollide ?? 'none']];
  if (options.contactSolref) flex.solref.set(options.contactSolref);
  if (options.contactSolimp) flex.solimp.set(options.contactSolimp);

  // The implicit edge (length) equality is an unnamed mjEQ_FLEX row; found by type.
  let edge: MjsEquality | undefined;
  for (let e = mj.mjs_firstElement(spec, mj.mjtObj.mjOBJ_EQUALITY); e; e = mj.mjs_nextElement(spec, e)) {
    const q = mj.mjs_asEquality(e);
    if (q && q.type.value === mj.mjtEq.mjEQ_FLEX.value) edge = q;
  }
  if (!edge) notes.push('edge equality not found in the spec after mjs_makeFlex(equality=1)');
  if (edge && options.edgeSolref) edge.solref.set(options.edgeSolref);
  if (edge && options.edgeSolimp) edge.solimp.set(options.edgeSolimp);

  const anchors = points.map((point, k) => {
    const prefix = `rv_cable_${id}_pt${k}`;
    const p = [x(point.vertex), 0, z];
    const body = mj.mjs_addBody(world, def)!;
    mj.mjs_setName(body.element, `${prefix}_anchor`);
    body.mocap = true;
    body.pos.set(p);
    const fingers = point.fingers ? [`${prefix}_finger0`, `${prefix}_finger1`] : [];
    fingers.forEach((name, side) => {
      const f = mj.mjs_addBody(world, def)!;
      mj.mjs_setName(f.element, name);
      f.mocap = true;
      f.pos.set([p[0], p[1] + (side ? 1 : -1) * (radius + 0.004 + 0.012), p[2]]);
      const g = mj.mjs_addGeom(f, def)!;
      mj.mjs_setName(g.element, `${name}_geom`);
      g.type = mj.mjtGeom.mjGEOM_BOX;
      g.size.set([0.02, 0.004, 0.012]);
      g.friction.set([1, 0.005, 0.0001]);
    });
    const weld = mj.mjs_addEquality(spec, def)!;
    mj.mjs_setName(weld.element, `${prefix}_weld`);
    weld.type = mj.mjtEq.mjEQ_WELD;
    weld.objtype = mj.mjtObj.mjOBJ_BODY;
    weld.name1 = `${prefix}_anchor`;
    weld.name2 = vertexNames[point.vertex];
    weld.active = point.active ?? false;
    weld.solref.set(options.solref ?? [0.004, 1]);
    weld.solimp.set(options.solimp ?? [0.95, 0.99, 0.001]);
    return { name: `${prefix}_anchor`, weld: `${prefix}_weld`, vertex: point.vertex, fingers };
  });

  let disposed = false;
  return { spec, flex, edge, notes,
    layout: { vertexNames, anchors, radius, timestep },
    compile() {
      // mj_compile throws a JS error with the compiler message on failure; a new model every call.
      return mj.mj_compile(spec, vfs);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      vfs.delete();
      spec.delete();
    } };
}
