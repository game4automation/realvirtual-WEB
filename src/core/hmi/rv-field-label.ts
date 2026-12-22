// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Whole camel words that are a plural acronym spelled in lower case in the source name (`DeleteMus`). */
const PLURAL_ACRONYM_WORDS: Record<string, string> = { Mus: 'MUs' };

/** Presentation only: technical names remain the editor and command identifiers. */
export function fieldDisplayLabel(fieldName: string, schemaMeta?: { label?: unknown; title?: unknown }): string {
  for (const value of [schemaMeta?.label, schemaMeta?.title]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  if (/\s/.test(fieldName)) return fieldName;
  // Units are suffixes only: never reinterpret a word in the middle of a name.
  const suffix = fieldName.match(/(NPerM|Mm|Deg|Ms)$/)?.[0];
  const units: Record<string, string> = { NPerM: 'N per m', Mm: 'mm', Deg: 'deg', Ms: 'ms' };
  const stem = suffix ? fieldName.slice(0, -suffix.length) : fieldName;
  // A plural acronym (upper-case run + "s" at a word end: MUs, UVs, IDs) keeps its form:
  // the "s" is parked as  so the camel splitting below cannot cut it off.
  const words = stem.replace(/([A-Z]{2,})s(?![a-z])/g, '$1').replace(/(?=[A-Z])/g, ' ')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').trim().split(/\s+/);
  const label = words.map((word, i) => /^[A-Z][A-Z0-9]+?$/.test(word)
    ? word : PLURAL_ACRONYM_WORDS[word] ?? (i === 0 ? word : word.toLowerCase()))
    .join(' ').replace(//g, 's');
  return [label, suffix ? units[suffix] : ''].filter(Boolean).join(' ');
}
