// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RetargetGroup } from '../engine/rv-retarget-inventory';
import { clearProblemsWhere, reportProblem } from './problems-store';

/** Replace the complete inventory for this document, including an empty result. */
export function replaceRetargetProblems(documentKey: string, groups: readonly RetargetGroup[]): void {
  const idOf = (g: RetargetGroup) => `reference-retarget:${documentKey}:${g.address}`;
  const wanted = new Set(groups.map(idOf));
  clearProblemsWhere(e => e.code === 'reference-retarget' && e.documentKey === documentKey && !wanted.has(e.id));
  for (const g of groups) reportProblem({
    id: idOf(g), code: 'reference-retarget', severity: 'warning', documentKey, retarget: structuredClone(g),
    title: `${g.sites.length} values point to a node that no longer exists in ${g.placement}`,
    detail: g.sites.map(s => s.label).join(', '),
  });
}
