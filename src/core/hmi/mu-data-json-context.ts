// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { MUDataJson } from '../engine/rv-mu-data-doc-types';
import { loadMuDataDocumentConfig } from '../engine/rv-mu-data-doc-store';
import type { MUDataField } from '../engine/rv-mu-data-types';
import { formatMuDataPath, parseMuDataPath } from '../engine/rv-mu-data-path';
import type { JsonRuleIssue } from './json-editor/rv-json-field-context';

/** Runtime admission supplies syntax, value, path and limit findings for authored Data. */
export function muDataJsonIssues(text: string, fields: unknown = []): JsonRuleIssue[] {
  let value: MUDataJson;
  try { value = JSON.parse(text); }
  catch { return [{ path: [], severity: 'error', message: 'Invalid JSON syntax.' }]; }
  const issues: JsonRuleIssue[] = [];
  // Runtime owns Data/Fields precedence and every document bound; do not duplicate its arithmetic.
  const loaded = loadMuDataDocumentConfig({ Data: text,
    Fields: Array.isArray(fields) ? fields.filter((field): field is MUDataField => field !== null && typeof field === 'object'
      && typeof field.Name === 'string') : [] });
  const nonObject = value === null || typeof value !== 'object' || Array.isArray(value);
  for (const issue of loaded.issues) {
    if (nonObject && issue.code === 'mu-data-path' && issue.detail === 'Data must contain a JSON object.') continue;
    if (issue.code === 'mu-data-limit' || issue.code === 'mu-data-path'
      || issue.code === 'mu-data-value') {
      issues.push({ path: [], severity: 'error', message: issue.detail });
    } else issues.push({ path: [], severity: 'warning', message: issue.detail });
  }
  if (nonObject) {
    issues.push({ path: [], severity: 'warning', message: 'Data must contain a JSON object; the runtime will start with an empty Data object.' });
  }
  return issues;
}

export function muDataPathError(text: string): string | undefined {
  const parsed = parseMuDataPath(text);
  return parsed.ok ? undefined : `${parsed.reason} (column ${parsed.position + 1})`;
}

/** Includes intermediate objects and lists; the formatter quotes special property names. */
export function muDataPathSuggestions(text: unknown): string[] {
  if (typeof text !== 'string') return [];
  let value: unknown;
  try { value = JSON.parse(text); } catch { return []; }
  const paths: string[] = [];
  function visit(item: unknown, path: (string | number)[]) {
    if (path.length > 8) return;
    if (path.length) {
      let text: string;
      try { text = formatMuDataPath(path); } catch { return; }
      if (!muDataPathError(text)) paths.push(text);
    }
    if (item === null || typeof item !== 'object') return;
    for (const [key, child] of Object.entries(item)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      visit(child, [...path, Array.isArray(item) ? Number(key) : key]);
    }
  }
  visit(value, []);
  return paths;
}
