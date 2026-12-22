// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * quality-tracking.ts -- test-yield bookkeeping for DES stations (prototype).
 *
 * A Station with `FirstPassYield` < 100 % draws a pass/fail per test, retests a
 * failed part up to `MaxRetests` times and marks the part in `mu.prop.quality`:
 *   'OK'      passed every test the first time
 *   'RETEST'  passed, but needed at least one retest somewhere
 *   'NOK'     failed its last allowed retest (reject)
 * The worst grade wins along the line. The component property bag owns its counters.
 */

import type { Object3D } from 'three';
import type { JsonValue } from '../../../core/material-flow/material-flow-self';
import type { DESMU } from '../rv-des-mu';

export type QualityGrade = 'OK' | 'RETEST' | 'NOK';

const RANK: Record<QualityGrade, number> = { OK: 0, RETEST: 1, NOK: 2 };

/** Tray colours of a graded part (visual marking). */
export const QUALITY_COLOR: Record<QualityGrade, number> = {
  OK: 0x3fb950,
  RETEST: 0xf0a020,
  NOK: 0xe5484d,
};

export function resetGrades(prop: Record<string, JsonValue>): void {
  prop.gradeOK = prop.gradeRetest = prop.gradeNOK = 0;
}

/** Only a committed sink consumption counts. Ignore untested parts. */
export function bookGrade(prop: Record<string, JsonValue>, mu: DESMU): void {
  const grade = mu.prop.quality;
  if (grade !== 'OK' && grade !== 'RETEST' && grade !== 'NOK') return;
  const key = grade === 'RETEST' ? 'gradeRetest' : grade === 'NOK' ? 'gradeNOK' : 'gradeOK';
  prop[key] = Number(prop[key] ?? 0) + 1;
}

/** The worse of two grades. */
export function worseGrade(a: unknown, b: QualityGrade): QualityGrade {
  const cur: QualityGrade = a === 'RETEST' || a === 'NOK' ? a : 'OK';
  return RANK[b] > RANK[cur] ? b : cur;
}

interface TintableMesh { isMesh?: boolean; material?: unknown; userData: Record<string, unknown> }
interface ColorMaterial { color?: { setHex(h: number): void }; clone(): ColorMaterial }

/**
 * Tint the part's own body (the `_Shape` mesh directly below the MU root, e.g.
 * the carrier tray) in the grade colour. The material is cloned once per visual
 * so the template and other parts keep theirs. A part without a visual (fast
 * forward) is skipped; the grade stays in `mu.prop.quality`.
 */
export function tintMuVisual(visual: unknown, grade: QualityGrade): void {
  const root = (visual as { node?: Object3D } | null | undefined)?.node;
  if (!root) return;
  let tray: Object3D | null = null;
  root.traverse((o) => { if (!tray && o.name === 'Tray') tray = o; });
  const shape = root.children.find((c) => c.name === '_Shape' || c.name.startsWith('_Shape'));
  const target: Object3D = tray ?? shape ?? root;
  target.traverse((o) => {
    const m = o as unknown as TintableMesh;
    if (!m.isMesh || !m.material || Array.isArray(m.material)) return;
    if (!m.userData.rvQualityTint) {
      m.material = (m.material as ColorMaterial).clone();
      m.userData.rvQualityTint = true;
    }
    (m.material as ColorMaterial).color?.setHex(QUALITY_COLOR[grade]);
  });
}
