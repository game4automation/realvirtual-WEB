// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { MUDataDocumentConfig, MUDataJson, MUDataPath } from '../engine/rv-mu-data-doc-types';
import type { MUDataField } from '../engine/rv-mu-data-types';
import { loadMuDataDocumentConfig } from '../engine/rv-mu-data-doc-store';
import { formatMuDataPath, getAtPath, parseMuDataPath } from '../engine/rv-mu-data-path';
import { resolveWriteKind, type MUDataWriteKind } from '../engine/rv-mu-data-write-kind';

interface Template { fields: readonly MUDataField[]; value: MUDataJson }
export interface MUDataDeclarations { templates: readonly Template[]; candidates: readonly string[] }
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The runtime parser also guards every attempted commit from the path editor. */
export function stationPathAdmission(text: string): { ok: boolean; reason?: string } {
  const parsed = parseMuDataPath(text);
  if (!parsed.ok) return { ok: false, reason: `${parsed.reason} (column ${parsed.position + 1})` };
  return text.trim() ? { ok: true } : { ok: false, reason: 'Enter an MUData path.' };
}

interface StationTarget { kind: MUDataWriteKind; source: 'declaration' | 'value' }

/** Known kinds must agree; any value-only template prevents a declaration guarantee. */
export function stationTargetResolution(declarations: MUDataDeclarations, text: unknown): StationTarget | undefined {
  if (typeof text !== 'string' || !text.trim()) return undefined;
  const parsed = parseMuDataPath(text);
  if (!parsed.ok) return undefined;
  let result: StationTarget | undefined;
  for (const template of declarations.templates) {
    const target = { path: parsed.segments, fields: template.fields };
    const declared = resolveWriteKind(target);
    const next = declared ?? resolveWriteKind({ ...target, value: getAtPath(template.value, parsed.segments) });
    if (!next) continue;
    if (result && next !== result.kind) return undefined;
    result = { kind: next, source: !declared || result?.source === 'value' ? 'value' : 'declaration' };
  }
  return result;
}

/** Preserve the writer's G7 kind and consensus, independently of reader presentation. */
export function stationTargetKind(declarations: MUDataDeclarations, text: unknown): MUDataWriteKind | undefined {
  return stationTargetResolution(declarations, text)?.kind;
}

/** Read authored templates once per declaration-index revision; never touch live MU state. */
export function collectMUDataDeclarations(root: Object3D | null | undefined): MUDataDeclarations {
  const templates: Template[] = [], candidates = new Set<string>();
  const offer = (path: MUDataPath) => {
    if (!path.length || path.length > 8) return;
    try {
      const text = formatMuDataPath(path);
      if (stationPathAdmission(text).ok) candidates.add(text);
    } catch { /* Invalid authored keys remain visible in the MUData editor. */ }
  };
  root?.traverse(node => {
    for (const [type, block] of Object.entries(node.userData?.realvirtual ?? {})) {
      if (!/^MUData(?:_\d+)?$/.test(type) || !object(block)) continue;
      const fields = Array.isArray(block.Fields) ? block.Fields.filter((entry): entry is MUDataField =>
        object(entry) && typeof entry.Name === 'string' && ['Int', 'Float', 'Bool', 'Text'].includes(String(entry.Type))) : [];
      const config = { ...block, Fields: fields } as MUDataDocumentConfig;
      const loaded = loadMuDataDocumentConfig(config);
      templates.push({ fields, value: loaded.value });
      for (const field of fields) offer([field.Name]);
      const visit = (value: MUDataJson, path: MUDataPath) => {
        offer(path);
        if (path.length >= 8 || value === null || typeof value !== 'object') return;
        for (const [key, child] of Object.entries(value)) visit(child, [...path, Array.isArray(value) ? Number(key) : key]);
      };
      visit(loaded.value, []);
    }
  });
  return { templates, candidates: [...candidates].sort() };
}

/** Candidate paths with their consensus kind; preserves the declaration-query API. */
export function declaredMUDataFields(root: Object3D | null | undefined): Map<string, MUDataWriteKind | null> {
  const declarations = collectMUDataDeclarations(root);
  return new Map(declarations.candidates.map(path => [path, stationTargetKind(declarations, path) ?? null]));
}
