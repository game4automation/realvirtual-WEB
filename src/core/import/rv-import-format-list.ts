// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { isReleased } from '../rv-release-gate';
import { importFormatRegistry } from './rv-import-formats';
import type { ImportFormatRegistry } from './rv-import-formats';
import type { ImportSignature, RegisteredImportFormat, ImportStage } from './rv-import-format-types';

declare const __RV_STAGES__: Record<string, ImportStage>;

function validSignature(s: ImportSignature): boolean {
  return Number.isInteger(s.offset) && s.offset >= 0 &&
    ((s.ascii !== undefined && s.hex === undefined && /^[\x00-\x7f]+$/.test(s.ascii)) ||
      (s.hex !== undefined && s.ascii === undefined && /^(?:[\da-f]{2})+$/i.test(s.hex)));
}

/** Validate and filter declarations only when import metadata is requested. */
export function listImportFormats(store: Pick<ImportFormatRegistry, 'raw'> = importFormatRegistry): RegisteredImportFormat[] {
  const entries = new Map<string, RegisteredImportFormat>();
  for (const [owner, formats] of store.raw()) {
    for (const f of formats) {
      if (!f.id || !f.label || !f.extensions.length || f.extensions.some(e => !/^[a-z0-9_]+$/.test(e)) ||
        [...(f.signatures ?? []), ...(f.foreign ?? []).flatMap(x => x.signatures)].some(s => !validSignature(s))) {
        console.warn(`[ImportFormats] Invalid declaration: ${f.id}`); continue;
      }
      if (f.gate && !isReleased(f.gate)) continue;
      try { if (f.killSwitch?.off.includes(localStorage.getItem(f.killSwitch.key) ?? '')) continue; } catch { /* Storage may be unavailable. */ }
      if (entries.has(f.id)) { console.warn(`[ImportFormats] Duplicate format: ${f.id}`); continue; }
      const stages = import.meta.env.MODE === 'test' && Object.hasOwn(globalThis, '__RV_STAGES__')
        ? (globalThis as typeof globalThis & { __RV_STAGES__: Record<string, ImportStage> }).__RV_STAGES__
        : typeof __RV_STAGES__ === 'undefined' ? {} : __RV_STAGES__;
      entries.set(f.id, { ...f, owner, stage: stages[f.gate ?? owner] ?? stages[owner] ?? 'stable' });
    }
  }
  return [...entries.values()];
}

export function candidatesFor(ext: string, store: Pick<ImportFormatRegistry, 'raw'> = importFormatRegistry): RegisteredImportFormat[] {
  return listImportFormats(store).filter(f => f.extensions.includes(ext));
}

/** Strip Creo's numeric revision only after a part or assembly extension. */
export function importExtensionOf(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? name).replace(/\.(prt|asm)\.\d+$/i, '.$1');
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}
