// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Customer-name guard for the PUBLIC tree.
 *
 * The public repo is a plain mirror, so a customer's name anywhere in it is a disclosure: in a
 * comment, a help text, a doc page, a test title, a fixture, a measurement file, a file NAME or
 * the node names inside a GLB. This test reads the customer register (`customers/<slug>.json` of
 * the private sibling) and fails when a register name appears as a word in any git-tracked file.
 * The names come from the register, never from this file.
 *
 * - READ-ONLY: it never writes the register and cannot block a delivery; it is a test.
 * - Skips without the private sibling (community checkout) or with RV_SKIP_CUSTOMER_NAME_GUARD=1.
 * - Scope (gitweb 6.11.5): EVERY git-tracked file — paths, text content, and the JSON chunk of
 *   every `.glb`. There is no exemption for tests/, e2e/, spikes/ or docs/: a test that pins a
 *   customer project belongs in the private sibling's tests/, a measurement of a customer model in
 *   the private sibling's docs/. Other binaries (images, archives, wasm) are not text and are
 *   checked by the publish guards, not here.
 * - The ONLY exception is a vendor/product name that is also a register entry (a manufacturer
 *   whose public demo or AAS data ships with realvirtual, e.g. a drive or automation vendor). That
 *   list lives in the private sibling, `tests/fixtures/customer-names-public.json`
 *   (`{ "names": { "<name>": "<reason>" } }`), so the public tree carries no name and no
 *   allowlist of names at all. Every entry needs a reason and must still be a register name.
 */
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { registerNames, vendorExceptionNames } from '../scripts/lib/customer-register.mjs';

const ROOT = resolve(__dirname, '..');

function findPrivateRoot(): string | null {
  const candidates: string[] = [];
  if (process.env.RV_PRIVATE_ROOT) candidates.push(process.env.RV_PRIVATE_ROOT);
  candidates.push(resolve(ROOT, '../realvirtual-WebViewer-Private~'));
  try {
    // A worktree has no sibling; the canonical checkout's sibling holds the same register.
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    candidates.push(resolve(common, '../../realvirtual-WebViewer-Private~'));
  } catch { /* no git */ }
  return candidates.find((c) => existsSync(join(c, 'customers'))) ?? null;
}

/** Names the register declares: slug parts and the first word of the display name (shared with the budget redaction). */
export { registerNames };

/** The private vendor/product exceptions: name -> reason (empty without the file). */
export const publicVendorNames = vendorExceptionNames;

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);
const MAX_TEXT_BYTES = 20_000_000;

/** Every git-tracked file (repo-relative, forward slashes); a plain walk without git. */
export function trackedFiles(root: string = ROOT): string[] {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split('\0').filter(Boolean);
  } catch {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) { if (!SKIP_DIRS.has(name)) walk(full); continue; }
        files.push(relative(root, full).split(sep).join('/'));
      }
    };
    walk(root);
    return files;
  }
}

/** The JSON chunk of a `.glb` (node names, extras), or '' when the file is not a GLB. */
function glbJsonText(full: string): string {
  const fd = openSync(full, 'r');
  try {
    const head = Buffer.alloc(20);
    if (readSync(fd, head, 0, 20, 0) < 20 || head.readUInt32LE(0) !== 0x46546c67) return '';
    const len = head.readUInt32LE(12);
    if (len <= 0 || len > 512 * 1024 * 1024) return '';
    const chunk = Buffer.alloc(len);
    readSync(fd, chunk, 0, len, 20);
    return chunk.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** The text a file contributes to the scan: its content when it is text, a GLB's JSON chunk, else ''. */
function scannableText(full: string): string {
  if (!existsSync(full)) return '';
  const st = statSync(full);
  if (!st.isFile()) return '';
  if (full.toLowerCase().endsWith('.glb')) return glbJsonText(full);
  if (st.size > MAX_TEXT_BYTES) return '';
  const bytes = readFileSync(full);
  if (bytes.subarray(0, 8000).includes(0)) return '';   // binary
  return bytes.toString('utf8');
}

/** repo-relative file -> sorted names found as words (case-insensitive), in its path or its text. */
export function findHits(names: string[], files: string[] = trackedFiles(), root: string = ROOT): Record<string, string[]> {
  const hits: Record<string, string[]> = {};
  if (names.length === 0) return hits;
  const re = new RegExp(`\\b(${names.join('|')})`, 'gi');
  for (const file of files) {
    const found = new Set<string>();
    for (const m of file.matchAll(re)) found.add(m[1].toLowerCase());
    for (const m of scannableText(join(root, file)).matchAll(re)) found.add(m[1].toLowerCase());
    if (found.size) hits[file] = [...found].sort();
  }
  return hits;
}

const privateRoot = process.env.RV_SKIP_CUSTOMER_NAME_GUARD === '1' ? null : findPrivateRoot();

describe.skipIf(!privateRoot)('public tree carries no customer names (register-driven, no exemptions)', () => {
  const names = privateRoot ? registerNames(privateRoot) : [];
  const vendors = privateRoot ? publicVendorNames(privateRoot) : {};
  const checked = names.filter((n) => !(n in vendors));
  const hits = privateRoot ? findHits(checked) : {};

  it('reads register names', () => {
    expect(names.length).toBeGreaterThan(0);
    expect(checked.length).toBeGreaterThan(0);
  });

  it('every vendor exception is a register name with a reason', () => {
    const bad = Object.entries(vendors)
      .filter(([name, reason]) => !names.includes(name) || typeof reason !== 'string' || reason.length < 8)
      .map(([name]) => name);
    expect(bad, 'tests/fixtures/customer-names-public.json (private sibling): stale name or no reason').toEqual([]);
  });

  it('has no register name in any tracked file (paths, text, GLB JSON)', () => {
    const unexpected = Object.entries(hits).map(([file, found]) => `${file}: ${found.join(', ')}`);
    expect(unexpected, 'customer name in the public tree - neutralize it, or move the file to the private sibling').toEqual([]);
  });
});
