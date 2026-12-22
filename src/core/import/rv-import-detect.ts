// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { ImportFormatRegistry } from './rv-import-formats';
import type { ImportSignature, ImportSniffResult } from './rv-import-format-types';
import { candidatesFor, importExtensionOf } from './rv-import-format-list';
import { importProviderRegistry } from './rv-import-provider';
import type { RVViewer } from '../rv-viewer';

type Candidate = { formatId: string; owner: string };
export type Detection =
  | ({ kind: 'format' } & Candidate)
  | { kind: 'ambiguous'; candidates: readonly Candidate[] }
  | { kind: 'refused'; label: string; refusal: string }
  | { kind: 'unknown'; reason?: string };

function matches(head: Uint8Array, s: ImportSignature): boolean {
  const bytes = s.ascii !== undefined ? Array.from(s.ascii, c => c.charCodeAt(0)) : (s.hex!.match(/../g) ?? []).map(b => parseInt(b, 16));
  return s.offset + bytes.length <= head.length && bytes.every((b, i) => head[s.offset + i] === b);
}
export function detectImportFormat(name: string, head: Uint8Array, registry?: Pick<ImportFormatRegistry, 'raw'>): Detection {
  const candidates = candidatesFor(importExtensionOf(name), registry);
  const bytes = head.subarray(0, 4096);
  for (const f of candidates) for (const foreign of f.foreign ?? []) {
    if (foreign.signatures.some(s => matches(bytes, s))) return { kind: 'refused', label: foreign.label, refusal: foreign.refusal };
  }
  const hits = candidates.filter(f => f.signatures?.some(s => matches(bytes, s)));
  const candidate = (f: typeof candidates[number]): Candidate => ({ formatId: f.id, owner: f.owner });
  if (hits.length === 1) return { kind: 'format', ...candidate(hits[0]) };
  if (hits.length > 1) return { kind: 'ambiguous', candidates: hits.map(candidate) };
  if (candidates.length === 1 && !candidates[0].signatures?.length && !candidates[0].sniff) return { kind: 'format', ...candidate(candidates[0]) };
  if (candidates.length > 1 || candidates.some(f => f.sniff)) return { kind: 'ambiguous', candidates: candidates.map(candidate) };
  return { kind: 'unknown' };
}
export async function detectImportFile(file: File): Promise<Detection> {
  return detectImportFormat(file.name, new Uint8Array(await file.slice(0, 4096).arrayBuffer()));
}
export async function resolveDetection(viewer: Pick<RVViewer, 'features'>, detection: Detection, file: File): Promise<Detection> {
  if (detection.kind !== 'ambiguous') return detection;
  const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
  const hits: Candidate[] = [];
  const ensured = new Set<string>();
  const sniffed = new Map<string, ImportSniffResult>();
  for (const c of detection.candidates) {
    try {
      const providerOwner = c.owner.startsWith('provider:');
      if (!providerOwner && !ensured.has(c.owner)) { await viewer.features.ensure(c.owner, 'command:import.detect'); ensured.add(c.owner); }
      const providers = providerOwner ? [importProviderRegistry.get(c.owner.slice(9))] : importProviderRegistry.list();
      for (const p of providers) {
        if (!p || !(p.formats ?? p.importFormats?.map(f => f.id))?.includes(c.formatId) || !p.sniff) continue;
        if (!sniffed.has(p.id)) sniffed.set(p.id, await p.sniff(head, file));
        const result = sniffed.get(p.id);
        if (result && 'refused' in result) return { kind: 'refused', ...result.refused };
        if (result && 'formatId' in result && result.formatId === c.formatId) hits.push(c);
      }
    } catch (e) { return { kind: 'unknown', reason: `Import detection failed: ${String(e)}` }; }
  }
  const unique = hits.filter((h, i) => hits.findIndex(x => x.formatId === h.formatId && x.owner === h.owner) === i);
  return unique.length === 1 ? { kind: 'format', ...unique[0] } : { kind: 'unknown', reason: 'No unique format identified by an available import provider.' };
}
