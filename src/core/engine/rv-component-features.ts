// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { lazyCoreComponentFeatures } from './rv-lazy-core-components';

/** The component activation seam shared by FeatureLoader and the embed core. */
export interface ComponentFeatureSource {
  pendingAuthorableComponentTypes(): ReadonlySet<string>;
  ensureForComponentTypes(types: Iterable<string>): Promise<void>;
  pendingFeatureForComponentType?(type: string): string | null;
}

/** Explicit editor declarations from both sources, without loading any bodies. */
export function pendingAuthorableComponentTypes(
  features?: ComponentFeatureSource,
  core: ComponentFeatureSource = lazyCoreComponentFeatures,
): Set<string> {
  return new Set([...(features?.pendingAuthorableComponentTypes() ?? []), ...core.pendingAuthorableComponentTypes()]);
}

/** Await both sources before reading defaults or constructing an authored component. */
export async function ensureComponentTypes(
  types: Iterable<string>,
  features?: ComponentFeatureSource,
  core: ComponentFeatureSource = lazyCoreComponentFeatures,
): Promise<void> {
  // Materialize once: callers may supply a single-use iterable.
  const wanted = [...types];
  await features?.ensureForComponentTypes(wanted);
  await core.ensureForComponentTypes(wanted);
}
