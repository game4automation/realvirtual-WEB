// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { clearResolvedReferences } from './rv-resolved-reference-holders';

/** Share one set across every owner participating in a model teardown. */
export function disposeComponentOnce(component: unknown, seen: Set<unknown>, path = '<manager>'): void {
  if (seen.has(component)) return;
  seen.add(component);
  try {
    clearResolvedReferences(component as object);
    (component as { dispose?: () => void }).dispose?.();
  } catch (error) {
    console.warn(`[loader] component dispose failed at "${path}":`, error);
  }
}
