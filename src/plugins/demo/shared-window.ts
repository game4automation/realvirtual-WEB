// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * A registered window that several features show (the Drive and Sensor
 * monitors: the demo HMI and customer project HMIs), held per `scope`
 * (the viewer) and `panelId` (plan-2578 fix 9, plugins 4).
 *
 * The first acquire registers it, every acquire returns its own idempotent
 * release, and the LAST release first runs `teardown` (ends the window's
 * viewer state; it checks itself whether that state is still the window's)
 * and then unregisters the opener. Without the count, the first of two owners
 * to switch off would take the window from the one still active. Lives next to
 * the monitors (not in the eager register-window module): only they need it.
 */

const sharedWindows = new WeakMap<object, Map<string, { owners: number; release: () => void }>>();

export function acquireSharedWindow(scope: object, panelId: string, register: () => () => void, teardown: () => void): () => void {
  let byId = sharedWindows.get(scope);
  if (!byId) sharedWindows.set(scope, byId = new Map());
  const ids = byId;
  let entry = ids.get(panelId);
  if (!entry) ids.set(panelId, entry = { owners: 0, release: register() });
  entry.owners++;
  const held = entry;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--held.owners > 0) return;
    if (ids.get(panelId) === held) ids.delete(panelId);
    try { teardown(); } finally { held.release(); }
  };
}
