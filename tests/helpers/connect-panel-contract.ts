// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Shared by the source guards and their injection controls; safe for browser raw globs. */
export const CONNECT_PANEL_ABSENCE_RULES = {
  directAdd: [/await addInterface\(/, 'await addInterface(iface);'],
  directRemove: [/removeInterface\(iface.id\)/, 'removeInterface(iface.id);'],
} satisfies Record<string, readonly [RegExp, string]>;

export function connectPanelAbsenceViolations(sources: Record<string, string>, rule: keyof typeof CONNECT_PANEL_ABSENCE_RULES): string[] {
  const [pattern] = CONNECT_PANEL_ABSENCE_RULES[rule];
  return Object.entries(sources).filter(([, text]) => pattern.test(text)).map(([file]) => file);
}
