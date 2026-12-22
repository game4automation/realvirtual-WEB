// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const LIMIT = 2000;
export const MAX_STALE_SHRINK = 200;

/** LF breaks plus a final unterminated line; CRLF folds to LF, empty text is zero. */
export function countLines(text) {
  if (text.length === 0) return 0;
  const lf = text.replace(/\r\n/g, '\n');
  return (lf.match(/\n/g)?.length ?? 0) + (lf.endsWith('\n') ? 0 : 1);
}

/** Tracked source paths only, using exactly the plan-2364 Phase 0a counting scope. */
export function listCandidateFiles(repoRoot) {
  const tracked = execFileSync('git', ['ls-files', '-z'], {
    cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  return [...new Set(tracked.split('\0').filter(path => {
    if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(path)) return false;
    if (path.endsWith('.d.ts') || path.includes('.min.')) return false;
    if (/^(spikes|archive)\//.test(path)) return false;
    return !path.split('/').some(segment =>
      /^(node_modules|dist|dist-.*|public|vendor|third-party|third_party|thirdparty|generated|coverage)$/.test(segment));
  }))].sort();
}

/**
 * Read current worktree contents, never the index's blob. Deleted tracked files are absent.
 * The default returns only files above 2000; pass 0 to retain below-limit counts as well
 * when comparing, so a large shrink across the limit is measured exactly.
 */
export function measure(repoRoot, limit = LIMIT) {
  const files = {};
  for (const path of listCandidateFiles(repoRoot)) {
    let text;
    try {
      text = readFileSync(resolve(repoRoot, path), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const lines = countLines(text);
    if (lines > limit) files[path] = lines;
  }
  return files;
}

/** Pure comparison. Missing paths count as zero; supply measure(root, 0) for exact shrinks. */
export function compare(baseline, measured) {
  const violations = [];
  for (const [path, lines] of Object.entries(measured)) {
    if (lines > baseline.limit && !Object.hasOwn(baseline.files, path)) {
      violations.push(`${path}: new file above ${baseline.limit} lines (${lines}); split it`);
    }
  }
  for (const [path, pinned] of Object.entries(baseline.files)) {
    const lines = measured[path] ?? 0;
    if (lines > pinned + baseline.tolerance) {
      violations.push(`${path}: ${lines} lines, baseline ${pinned} + tolerance ${baseline.tolerance}; split it`);
    }
    if (pinned - lines > MAX_STALE_SHRINK) {
      violations.push(`${path}: shrank by ${pinned - lines} lines (${pinned} -> ${lines}); lower the fixture with node scripts/file-size-ratchet.mjs --write`);
    }
  }
  return violations;
}
