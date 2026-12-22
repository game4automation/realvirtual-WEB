// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { KeptDocumentInfo, RvDocumentEntry } from './rv-project-types';

const protectedSummaries = new WeakMap<RvDocumentEntry, number>();

/** Same summary whitespace normalization as the parser, without its length bound. */
export function summaryWithoutLimit(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s*[\r\n]+\s*/g, ' ').trim() : '';
}

export function protectedSummaryLength(row: RvDocumentEntry): number | undefined {
  return protectedSummaries.get(row);
}

/** Preserve the whole original block, never a normalized or truncated replacement. */
export function preserveLongerDocumentInfo(prev: RvDocumentEntry, next: RvDocumentEntry): void {
  const longer = summaryWithoutLimit(prev.documentInfo?.summary);
  const shorter = summaryWithoutLimit(next.documentInfo?.summary);
  if (next.documentInfo && shorter.length < longer.length && longer.startsWith(shorter)) {
    next.documentInfo = prev.documentInfo;
    protectedSummaries.set(next, longer.length);
  } else if (prev.documentInfo && next.documentInfo && sameKeptText(prev.documentInfo, next.documentInfo)) {
    const length = protectedSummaries.get(prev);
    if (length !== undefined) protectedSummaries.set(next, length);
  }
}

/** Exact text equality, independent of provenance and writer stamps. */
export function sameKeptText(a: Pick<KeptDocumentInfo, 'summary' | 'description'>, b: Pick<KeptDocumentInfo, 'summary' | 'description'>): boolean {
  return (a.summary ?? '') === (b.summary ?? '') && (a.description ?? '') === (b.description ?? '');
}

/**
 * Carry row-owned history through a scan overlay and rescue a disappearing
 * cache BEFORE it is dropped. Mutates only the caller's new row, never prev.
 * Call only while reconciling a row the file scan actually refreshed.
 */
export function keepDroppedDocumentInfo(prev: RvDocumentEntry, next: RvDocumentEntry, now = () => new Date().toISOString()): void {
  const kept: KeptDocumentInfo[] = [];
  const add = (entry: KeptDocumentInfo) => {
    if (!kept.some(other => sameKeptText(other, entry))) kept.push(entry);
  };
  const info = prev.documentInfo;
  if ((!next.documentInfo || !sameKeptText(info ?? {}, next.documentInfo)) && (info?.summary?.trim() || info?.description?.trim())) {
    const existing = [...(next.documentInfoKept ?? []), ...(prev.documentInfoKept ?? [])]
      .find(entry => sameKeptText(entry, info));
    add(existing ?? {
      ...(info.summary !== undefined ? { summary: info.summary } : {}),
      ...(info.description !== undefined ? { description: info.description } : {}),
      keptAt: now(), reason: next.documentInfo ? 'different-in-file' : 'missing-in-file',
    });
  }
  for (const entry of [...(next.documentInfoKept ?? []), ...(prev.documentInfoKept ?? [])]) add(entry);
  if (kept.length) next.documentInfoKept = kept.slice(0, 5);
}
