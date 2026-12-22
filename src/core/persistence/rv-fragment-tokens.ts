// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Transient opening tokens, captured before URL consumers and consumed once. */
const tokens = new Map<string, string>();
export function captureFragmentToken(name: string, value: string): void { tokens.set(name, value); }
export function takeFragmentToken(name: string): string | null {
  const value = tokens.get(name) ?? null;
  tokens.delete(name);
  return value;
}
