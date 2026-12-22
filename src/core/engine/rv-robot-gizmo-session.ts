// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Tab-local view state only: never a field, document op or storage key. */
let rotate = false;
const listeners = new Set<() => void>();
export const robotGizmoRotation = (): boolean => rotate;
export const subscribeRobotGizmoRotation = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
/** Command implementation owns writes; gizmos and menu providers only subscribe. */
export function setRobotGizmoRotation(on: boolean): void {
  if (rotate === on) return;
  rotate = on;
  for (const listener of listeners) listener();
}
