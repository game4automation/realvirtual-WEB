// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Handwritten production-form MJCF for plan-2316 Phase A. All XML lengths are metres.

export type Vec3 = [number, number, number];
export interface CablePoint {
  vertex: number;
  active?: boolean;
  fingers?: boolean;
}
export interface RodOptions {
  id?: string;
  segments?: number;
  lengthMm?: number;
  radiusMm?: number;
  massKg?: number;
  tableTopMm?: number;
  table?: boolean;
  heightMm?: number;
  timestep?: number;
  bendStiffness?: number;
  twistStiffness?: number;
  damping?: number;
  condim?: 1 | 3 | 4 | 6;
  friction?: Vec3;
  selfcollide?: 'none' | 'narrow' | 'bvh' | 'sap' | 'auto';
  marginMm?: number;
  vertices?: Vec3[];
  points?: CablePoint[];
  excludeFingers?: boolean;
  solref?: [number, number];
  solimp?: [number, number, number];
  /** Flex contact solref/solimp (cable vs. table/fingers/self); MuJoCo defaults when absent. */
  contactSolref?: [number, number];
  contactSolimp?: [number, number, number];
  /** solref of the implicit edge (length) equality; MuJoCo default when absent. */
  edgeSolref?: [number, number];
  edgeSolimp?: [number, number, number];
}

/** Plan 2.3, unchanged: moduli in Pa, viscoelastic damping in seconds. */
export function stiffnessMapping(bend = 0.5, twist = 0.5, damping = 0.1) {
  for (const value of [bend, twist, damping]) {
    if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error('Stiffness/damping outside 0..1');
  }
  return { young: 1e5 * 10 ** (3 * bend), shear: 1e5 * 10 ** (3 * twist), damping: 0.05 * damping };
}

export function buildRodModel(options: RodOptions = {}) {
  const id = options.id ?? 'spike';
  if (!/^[A-Za-z0-9_]+$/.test(id)) throw new Error('Cable id must be an MJCF-safe identifier');
  const radius = (options.radiusMm ?? 6) / 1000;
  const tableTop = (options.tableTopMm ?? 20) / 1000;
  const segments = options.segments ?? 40;
  const length = (options.lengthMm ?? 1000) / 1000;
  const z = options.heightMm === undefined ? tableTop + radius : options.heightMm / 1000;
  const vertices: Vec3[] = options.vertices ?? Array.from({ length: segments + 1 }, (_, i) =>
    [-length / 2 + length * i / segments, 0, z]);
  if (vertices.length < 3 || vertices.some(v => v.length !== 3 || !v.every(Number.isFinite))) {
    throw new Error('A rod needs at least three finite vertices');
  }
  const points = options.points ?? [{ vertex: 0 }, { vertex: vertices.length - 1 }];
  const timestep = options.timestep ?? 0.002;
  const material = stiffnessMapping(options.bendStiffness, options.twistStiffness, options.damping);
  const vertexNames = vertices.map((_, i) => `cable_${i}`); // Verified by S1 in the 4.0 WASM.
  const anchors = points.map((point, k) => {
    if (!Number.isInteger(point.vertex) || !vertices[point.vertex]) throw new Error('Invalid cable point vertex');
    const prefix = `rv_cable_${id}_pt${k}`;
    return { ...point, name: `${prefix}_anchor`, weld: `${prefix}_weld`,
      fingers: point.fingers ? [`${prefix}_finger0`, `${prefix}_finger1`] : [] };
  });
  const anchorXml = anchors.map(a => {
    const p = vertices[a.vertex];
    return `<body name="${a.name}" mocap="true" pos="${p.join(' ')}"/>
      ${a.fingers.map((name, side) => `<body name="${name}" mocap="true"
        pos="${p[0]} ${p[1] + (side ? 1 : -1) * (radius + 0.004 + 0.012)} ${p[2]}">
        <geom name="${name}_geom" type="box" size="0.02 0.004 0.012" friction="1 0.005 0.0001"/>
      </body>`).join('\n')}`;
  }).join('\n');
  const exclusions = options.excludeFingers ? anchors.flatMap(a => {
    // Three nearest vertices, including the endpoint and its two neighbours.
    const nearest = vertices.map((_, i) => i).sort((i, j) =>
      Math.abs(i - a.vertex) - Math.abs(j - a.vertex)).slice(0, 3);
    return a.fingers.flatMap(f => nearest.map(i =>
      `<exclude body1="${f}" body2="${vertexNames[i]}"/>`));
  }) : [];
  const xml = `<mujoco model="phase_a_rod">
    <compiler angle="radian"/>
    <option integrator="discrete" timestep="${timestep}" gravity="0 0 -9.81"/>
    <worldbody><frame name="root">
      ${options.table === false ? '' : `<geom name="table" type="box" pos="0 0 ${tableTop - 0.02}"
        size="2 2 0.02" friction="1 0.005 0.0001"/>`}
      <flexcomp name="cable" type="direct" dim="1"
        point="${vertices.flat().join(' ')}"
        element="${vertices.slice(1).flatMap((_, i) => [i, i + 1]).join(' ')}"
        radius="${radius}" mass="${options.massKg ?? 0.3}">
        <edge equality="true"${options.edgeSolref ? ` solref="${options.edgeSolref.join(' ')}"` : ''}${options.edgeSolimp ? ` solimp="${options.edgeSolimp.join(' ')}"` : ''}/>
        <elasticity young="${material.young}" shear="${material.shear}" damping="${material.damping}"/>
        <contact condim="${options.condim ?? 3}" friction="${(options.friction ?? [1, 0.005, 0.0001]).join(' ')}"
          selfcollide="${options.selfcollide ?? 'none'}" margin="${(options.marginMm ?? 0) / 1000}"${options.contactSolref ? ` solref="${options.contactSolref.join(' ')}"` : ''}${options.contactSolimp ? ` solimp="${options.contactSolimp.join(' ')}"` : ''}/>
      </flexcomp>
      ${anchorXml}
    </frame></worldbody>
    <equality>${anchors.map(a => `<weld name="${a.weld}" body1="${a.name}"
      body2="${vertexNames[a.vertex]}" active="${a.active ?? false}"
      solref="${(options.solref ?? [0.004, 1]).join(' ')}"
      solimp="${(options.solimp ?? [0.95, 0.99, 0.001]).join(' ')}"/>`).join('\n')}</equality>
    ${exclusions.length ? `<contact>${exclusions.join('\n')}</contact>` : ''}
  </mujoco>`;
  return { xml, vertices, vertexNames, anchors, radius, tableTop, timestep, material };
}
