// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The Problems entry of a refused parametric variant (ui-surfaces N1/N4): one per
 * placement, id `parametric-variant-budget:<placementId>`, cleared when the placement
 * builds; a document change drops the code (rv-viewer-model-load). Kept out of
 * problems-store, which is at its size limit.
 */
import { clearProblem, reportProblem } from '../hmi/problems-store';
import { PROBLEM_VARIANT_BUDGET } from './rv-model-cache-options';

/** Reports `error` when it is a variant-budget refusal; false for any other error. */
export function reportVariantBudgetProblem(id: string, error: unknown, nodePath?: string): boolean {
  const e = error as { code?: string; message?: string } | null;
  if (e?.code !== PROBLEM_VARIANT_BUDGET) return false;
  reportProblem({ id: `${PROBLEM_VARIANT_BUDGET}:${id}`, severity: 'error', code: PROBLEM_VARIANT_BUDGET,
    title: 'Parametric part memory limit reached', detail: e.message ?? String(error), nodePath });
  return true;
}

export function clearVariantBudgetProblem(id: string): void {
  clearProblem(`${PROBLEM_VARIANT_BUDGET}:${id}`);
}
