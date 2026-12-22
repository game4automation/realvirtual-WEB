// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The customer register of the private sibling (`customers/<slug>.json`), read for the guards that
 * keep customer names out of the public tree.
 *
 * - `registerNames` — the names a register declares: slug parts and the first word of the display
 *   name, at least four characters, without generic words. The names come from the register, never
 *   from the public tree.
 * - `redactRegisterNames` — the ONE neutral redaction of a text: every whole-word occurrence of a
 *   register name (case-insensitive) becomes {@link REDACTION_PLACEHOLDER}. The bundle-budget
 *   ceiling check accepts an otherwise append-only history entry when it changed by exactly this
 *   and nothing else (gitweb 6.11.5, Thomas 2026-12-22).
 *
 * Without the private sibling there is no register: `findRegisterRoot` answers `null` and callers
 * read an empty name list (nothing to find, nothing a redaction may replace).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SIBLING = 'realvirtual-WebViewer-Private~';

//! The neutral placeholder a redaction writes in place of a register name.
export const REDACTION_PLACEHOLDER = '[customer]';

//! Generic words of a slug or display name that are not a customer name by themselves.
export const GENERIC_REGISTER_WORDS = Object.freeze(['hochschule', 'industrial', 'security', 'technical', 'college', 'international', 'maschinentechnik', 'services']);

//! The private sibling root that holds `customers/`, or `null` (RV_PRIVATE_ROOT, sibling, a worktree's canonical sibling).
export function findRegisterRoot(webRoot = WEB_ROOT) {
  const candidates = [];
  if (process.env.RV_PRIVATE_ROOT) candidates.push(process.env.RV_PRIVATE_ROOT);
  candidates.push(resolve(webRoot, '..', SIBLING));
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: webRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    candidates.push(resolve(common, '..', '..', SIBLING));
  } catch { /* no git */ }
  return candidates.find((c) => existsSync(join(c, 'customers'))) ?? null;
}

//! Names the register declares: slug parts and the first word of the display name (sorted, lower case).
export function registerNames(privateRoot) {
  if (!privateRoot) return [];
  const dir = join(privateRoot, 'customers');
  if (!existsSync(dir)) return [];
  const generic = new Set(GENERIC_REGISTER_WORDS);
  const names = new Set();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json') || file.endsWith('.secrets.json')) continue;
    let entry;
    try { entry = JSON.parse(readFileSync(join(dir, file), 'utf8')); } catch { continue; }
    for (const part of String(entry?.customer ?? file.replace(/\.json$/, '')).toLowerCase().split('-')) {
      if (part.length >= 4 && !generic.has(part)) names.add(part);
    }
    const first = String(entry?.displayName ?? '').toLowerCase().match(/[a-z0-9]+/)?.[0];
    if (first && first.length >= 4 && !generic.has(first)) names.add(first);
  }
  return [...names].sort();
}

//! Path of the vendor/product exceptions inside the private sibling (`{ "names": { "<name>": "<reason>" } }`).
export const VENDOR_EXCEPTIONS_FILE = 'tests/fixtures/customer-names-public.json';

//! The private vendor/product exceptions: name -> reason (empty without the file).
export function vendorExceptionNames(privateRoot) {
  if (!privateRoot) return {};
  const file = join(privateRoot, VENDOR_EXCEPTIONS_FILE);
  if (!existsSync(file)) return {};
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  return parsed?.names && typeof parsed.names === 'object' ? parsed.names : {};
}

//! The names the guards check: the register names without the vendor/product exceptions.
export function checkedRegisterNames(privateRoot) {
  const vendors = vendorExceptionNames(privateRoot);
  return registerNames(privateRoot).filter((name) => !Object.hasOwn(vendors, name));
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

//! `text` with every whole-word, case-insensitive occurrence of a name replaced by the placeholder.
export function redactRegisterNames(text, names) {
  const list = (names ?? []).filter((n) => typeof n === 'string' && n.length > 0);
  if (typeof text !== 'string' || list.length === 0) return text;
  const re = new RegExp(`\\b(?:${list.map(escape).join('|')})\\b`, 'gi');
  return text.replace(re, REDACTION_PLACEHOLDER);
}
