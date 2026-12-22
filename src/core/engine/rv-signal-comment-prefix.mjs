// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Absolute addresses at the start of authored text. A bare decimal, a
 * symbol such as Motor1 or prose mentioning an address later is still text.
 * Keep this independent of the import pipeline (also used on model load). */
const PREFIX = /^\s*(%?(?:DB\d+\.DB(?:X\d+\.[0-7]|[BWD]\d+)|[IQMEA](?:X?\d+\.[0-7]|[BWD]\d+)))(?!\w|\.\d)/i;

// Reject other recognizable controller tokens when authoring. They are
// not S7 migration candidates. Arbitrary names and paths remain text.
const OTHER_ADDRESS = /^\s*(?:(?:D|HR)\d+(?!\w)|ns=\d+;[isgb]=\S+|\d+:(?:BOOL|BYTE|[LD]?INT|L?REAL|D?WORD|STRING)\b)/i;

export function hasSignalCommentAddress(value) {
  return typeof value === 'string' && (PREFIX.test(value) || OTHER_ADDRESS.test(value));
}

export function signalCommentPrefix(value) {
  if (typeof value !== 'string') return null;
  const match = PREFIX.exec(value);
  return match ? { address: match[1], text: value.slice(match[0].length).replace(/^\s*[·|:-]?\s*/, '').trim() } : null;
}
