#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * node scripts/file-size-ratchet.mjs          # check WEB and optional Private sibling
 * node scripts/file-size-ratchet.mjs --write  # lower/remove entries, never add or raise
 * Initial fixtures are deliberately checked in: this command cannot bless new large files.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compare, measure } from './lib/file-size-ratchet.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const privateRoot = resolve(root, '../realvirtual-WebViewer-Private~');
const fixturePath = 'tests/fixtures/file-size-ratchet.json';
const write = process.argv.includes('--write');

try {
  if (process.argv.slice(2).some(arg => arg !== '--write')) throw new Error('Usage: node scripts/file-size-ratchet.mjs [--write]');
  const repos = [{ name: 'WEB', root }];
  if (existsSync(resolve(privateRoot, '.git'))) repos.push({ name: 'Private', root: privateRoot });
  else console.log('Private: skipped (no sibling Git repository)');

  // Validate every repo before writing any fixture, including growth WITHIN test tolerance.
  const checks = repos.map(repo => {
    const fixture = resolve(repo.root, fixturePath);
    const baseline = JSON.parse(readFileSync(fixture, 'utf8'));
    const measured = measure(repo.root, 0);
    const violations = write ? [
      ...Object.entries(measured)
        .filter(([path, lines]) => lines > baseline.limit && !Object.hasOwn(baseline.files, path))
        .map(([path, lines]) => `${path}: new file above ${baseline.limit} lines (${lines}); split it`),
      ...Object.entries(baseline.files)
        .filter(([path, lines]) => (measured[path] ?? 0) > lines)
        .map(([path, lines]) => `${path}: grew from ${lines} to ${measured[path]}; refusing to raise the baseline`),
    ] : compare(baseline, measured);
    console.log(`${repo.name}: ${Object.values(measured).filter(lines => lines > baseline.limit).length} files above ${baseline.limit} lines; ${violations.length} violations`);
    for (const violation of violations) console.error(`  ${repo.name}: ${violation}`);
    return { ...repo, fixture, baseline, measured, violations };
  });

  if (checks.some(check => check.violations.length > 0)) {
    if (write) console.error('No fixtures written. Resolve growth/new over-limit files first.');
    process.exitCode = 1;
  } else {
    for (const { name, root: repoRoot, fixture, baseline, measured } of checks) {
      const files = Object.fromEntries(Object.keys(baseline.files).sort()
        .filter(path => (measured[path] ?? 0) > baseline.limit)
        .map(path => [path, Math.min(baseline.files[path], measured[path])]));
      if (JSON.stringify(files) === JSON.stringify(baseline.files)) {
        console.log(`${name}: baseline is current`);
      } else if (write) {
        let commit = null; // An initialized repository may not have its first commit yet.
        try {
          commit = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
            cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
          }).trim();
        } catch { /* Keep the measurement usable in an unborn Git repository. */ }
        const takenAt = {
          commit,
          measuredAt: new Date().toISOString(),
          worktree: true,
        };
        writeFileSync(fixture, JSON.stringify({ ...baseline, takenAt, files }, null, 2) + '\n');
        console.log(`${name}: lowered/removed entries in ${fixturePath}`);
      } else {
        console.log(`${name}: reductions available; run node scripts/file-size-ratchet.mjs --write`);
      }
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
