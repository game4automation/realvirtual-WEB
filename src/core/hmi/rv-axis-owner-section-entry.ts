// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { registerLazyInspectorSection } from './rv-inspector-section-store';

const registrations = new WeakMap<object, { users: number; off(): void }>();

/** Lazy inspector hosts share one entry per viewer and release it after the last unmount. */
export function acquireAxisOwnerSection(viewer: object): () => void {
  let entry = registrations.get(viewer);
  if (!entry) {
    entry = { users: 0, off: registerLazyInspectorSection(viewer, () => import('./rv-axis-owner-section')
      .then(module => ({ default: module.AxisOwnerSection }))) };
    registrations.set(viewer, entry);
  }
  entry.users++;
  const registration = entry;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--registration.users === 0) { registration.off(); registrations.delete(viewer); }
  };
}
