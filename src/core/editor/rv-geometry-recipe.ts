// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { AssetDocument } from './rv-asset-document';
import type { RVViewer } from '../rv-viewer';
import { geometryRecipeOf } from '../engine/rv-component-registry';
import { outermostReference } from '../engine/rv-reference-scope';
import { canRegenerate } from '../engine/rv-parametric-component';
import { clearProblemsOfCode, reportProblem, type ProblemInput } from '../hmi/problems-store';

export const GEOMETRY_RECIPE_CHILD = '_Shape';

export type GeometryRecipeWriter = (req: {
  doc: AssetDocument; nodePath: string; componentType: string;
  fieldName: string; value: unknown; reset: boolean; prev: unknown;
}) => Promise<void>;

const writers = new Map<string, GeometryRecipeWriter>();

export function registerGeometryRecipeWriter(converter: string, writer: GeometryRecipeWriter | null): void {
  if (writer) writers.set(converter, writer);
  else writers.delete(converter);
}

export function getGeometryRecipeWriter(converter: string): GeometryRecipeWriter | null {
  return writers.get(converter) ?? null;
}

export function isGeometryRecipeField(componentType: string, fieldName: string): boolean {
  return geometryRecipeOf(componentType)?.fields.includes(fieldName) === true;
}

/** One admission rule for document writes and every inspector editing path. */
export function geometryRecipeRefusal(
  viewer: RVViewer | null, doc: AssetDocument | null,
  nodePath: string, componentType: string, fieldName: string,
): { code: string; reason: string } | null {
  const decl = geometryRecipeOf(componentType);
  if (!decl?.fields.includes(fieldName)) return null;
  const node = viewer?.registry?.getNode(nodePath);
  if (node && outermostReference(node, viewer?.currentModelRoot ?? null)) {
    return { code: `${decl.converter}-override-refused`, reason: 'The shape of placed content is edited in its own asset — open it (descend) and change it there' };
  }
  if (doc?.lockOwner?.kind === 'test-run' || (viewer && !canRegenerate(viewer))) {
    return { code: `${decl.converter}-run-active`, reason: 'Stop the test run to change the shape' };
  }
  if (!doc) return { code: `${decl.converter}-asset-editor-required`, reason: 'Shape is edited in the asset editor' };
  if (!getGeometryRecipeWriter(decl.converter)) {
    return { code: `${decl.converter}-unavailable`, reason: 'Shape editing is not available in this edition' };
  }
  return null;
}

/** Closed vocabulary of the current converter; other converters use the same suffixes. */
export const GEOMETRY_RECIPE_PROBLEM_CODES = Object.freeze({
  override: 'primitive-override-refused',
  manual: 'primitive-manual-attach',
  stale: 'primitive-geometry-stale',
});
const reportedCodes = new Set<string>(Object.values(GEOMETRY_RECIPE_PROBLEM_CODES));

export function reportGeometryRecipeProblem(
  converter: string, kind: keyof typeof GEOMETRY_RECIPE_PROBLEM_CODES,
  problem: Omit<ProblemInput, 'code'>,
): void {
  const suffix = { override: 'override-refused', manual: 'manual-attach', stale: 'geometry-stale' }[kind];
  const code = converter === 'primitive' ? GEOMETRY_RECIPE_PROBLEM_CODES[kind] : `${converter}-${suffix}`;
  reportedCodes.add(code);
  reportProblem({ ...problem, code: code });
}

export function clearGeometryRecipeProblems(): void {
  for (const code of reportedCodes) clearProblemsOfCode(code);
}
