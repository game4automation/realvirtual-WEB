// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Registry success encloses a domain outcome; both layers must accept the edit. */
export function referenceEditRefusal(result: unknown): string | null {
  if (result === false) return 'The field edit was refused.';
  if (!result || typeof result !== 'object') return null;
  const value = result as Record<string, unknown>;
  const reasons: string[] = [];
  if (value.ok === false && typeof value.reason === 'string' && value.reason) reasons.push(value.reason);
  if (typeof value.error === 'string' && value.error) reasons.push(value.error);
  if (Array.isArray(value.rejected)) for (const entry of value.rejected) {
    reasons.push(typeof entry === 'string' && entry ? entry
      : referenceEditRefusal(entry && typeof entry === 'object' ? { ...entry, ok: false } : false) ?? 'The field edit was refused.');
  }
  const nested = referenceEditRefusal(value.value);
  if (nested) reasons.push(nested);
  if (reasons.length) return [...new Set(reasons)].join('; ');
  return value.ok === false ? 'The field edit was refused.' : null;
}
