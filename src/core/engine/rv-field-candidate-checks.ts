// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { registerFieldCandidateCheck as registerDispatcher } from './rv-component-registry';

type Check = Parameters<typeof registerDispatcher>[1];
interface Checks { primary?: Check; before: Set<Check>; unregister: () => void }
const registrations = new Map<string, Checks>();

/** A precheck composes with the primary check, regardless of module activation order. */
export function registerFieldCandidateCheck(type: string, check: Check, options?: { before?: boolean }): () => void {
  let checks = registrations.get(type);
  if (!checks) {
    const entry: Checks = { before: new Set(), unregister: () => {} };
    entry.unregister = registerDispatcher(type, (...args) => {
      const base = registrations.get(type.replace(/_\d+$/, ''));
      const before = entry.before.size ? entry.before : base?.before ?? entry.before;
      for (const candidate of [...before, entry.primary ?? base?.primary]) {
        const errors = candidate?.(...args);
        if (typeof errors === 'string' || errors && Object.keys(errors).length) return errors;
      }
      return {};
    });
    registrations.set(type, checks = entry);
  }
  const entry = checks;
  if (options?.before) entry.before.add(check);
  else entry.primary = check;
  return () => {
    if (options?.before) entry.before.delete(check);
    else if (entry.primary === check) entry.primary = undefined;
    if (!entry.primary && !entry.before.size && registrations.get(type) === entry) {
      entry.unregister();
      registrations.delete(type);
    }
  };
}
