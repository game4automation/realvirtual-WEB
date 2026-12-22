// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2641 guard 9.4: source classification, tier-boundary 7 and plugins 10. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as helper from './helpers/static-import-graph';
// @ts-expect-error -- plain Node .mjs implementation has no declarations.
import { PIN_METRIC } from '../scripts/lib/eager-metric.mjs';
// @ts-expect-error -- plain Node .mjs implementation has no declarations.
import { buildSourceModel, loadClassMaps, matchesGlob } from '../scripts/lib/eager-core-report.mjs';

type Rule = {
  pattern: string;
  class: 'stays' | 'existing-seam' | 'new-seam' | 'dead-or-duplicate';
  reason: string;
  seam?: string;
  fallback?: boolean;
  knownDuplicate?: boolean;
};
type SourceModule = { id: string; bytes: number };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapErrors(value: unknown, catalog: readonly string[], isPublic: boolean): string[] {
  if (!record(value) || !Array.isArray(value.rules)) return ['Class map must contain a rules array'];
  const errors: string[] = [];
  if (isPublic && (!Array.isArray(value.catalog) || !value.catalog.every(item => typeof item === 'string'))) {
    errors.push('Public catalog must be an array of strings');
  }
  for (const candidate of value.rules) {
    const label = JSON.stringify(candidate);
    if (!record(candidate)) {
      errors.push(`Invalid rule: ${label}`);
      continue;
    }
    const rule = candidate;
    if (typeof rule.pattern !== 'string') errors.push(`Invalid pattern: ${label}`);
    if (!['stays', 'existing-seam', 'new-seam', 'dead-or-duplicate'].includes(String(rule.class))) {
      errors.push(`Invalid class: ${label}`);
    }
    if (typeof rule.reason !== 'string' || !rule.reason.trim()) errors.push(`Empty reason: ${label}`);
    if (rule.class === 'existing-seam' || rule.class === 'new-seam') {
      if (typeof rule.seam !== 'string' || !catalog.includes(rule.seam)) errors.push(`Unknown seam: ${label}`);
    }
    if (rule.class === 'stays' && 'seam' in rule) errors.push(`stays carries a seam: ${label}`);
    if ('fallback' in rule && typeof rule.fallback !== 'boolean') errors.push(`Invalid fallback: ${label}`);
    if (isPublic && typeof rule.pattern === 'string'
      && (rule.pattern.startsWith('private/') || rule.pattern.includes('realvirtual-WebViewer-Private'))) {
      errors.push(`Private pattern in public map: ${label}`);
    }
  }
  return errors;
}

function publicTextErrors(text: string): string[] {
  return text.includes(['private', 'src', ''].join('/')) ? ['Private source path in public map text'] : [];
}

function coverage(modules: readonly SourceModule[], rules: readonly Rule[], hasPrivate: boolean) {
  const unmatched: string[] = [];
  const conflicts: string[] = [];
  const skipped: string[] = [];
  let totalBytes = 0;
  let explicitBytes = 0;
  for (const module of modules) {
    if (!hasPrivate && module.id.startsWith('private/')) {
      skipped.push(module.id);
      continue;
    }
    totalBytes += module.bytes;
    const rule = rules.find(candidate => matchesGlob(module.id, candidate.pattern));
    if (!rule) {
      unmatched.push(module.id);
      continue;
    }
    if (rule.fallback !== true) explicitBytes += module.bytes;
    if (rule.class === 'dead-or-duplicate' && rule.knownDuplicate !== true) conflicts.push(module.id);
  }
  return { unmatched, conflicts, skipped, totalBytes, explicitBytes,
    share: totalBytes > 0 ? explicitBytes / totalBytes : 0 };
}

describe('eager class map (9.4)', () => {
  const publicPath = resolve(helper.REPO_ROOT, 'tests/fixtures/eager-class-map.json');
  const privateRoot = resolve(helper.REPO_ROOT, '../realvirtual-WebViewer-Private~');
  const privatePath = resolve(privateRoot, 'tests/fixtures/eager-class-map.private.json');
  const publicText = readFileSync(publicPath, 'utf8');
  const publicMap = JSON.parse(publicText);
  const catalog: string[] = Array.isArray(publicMap.catalog)
    ? publicMap.catalog.filter((item: unknown) => typeof item === 'string') : [];

  it('validates public rules, catalog seams and the public tier boundary', () => {
    expect(mapErrors(publicMap, catalog, true)).toEqual([]);
    expect(publicTextErrors(publicText)).toEqual([]);
  });

  it.skipIf(!helper.HAS_PRIVATE)('validates private rules against the public catalog', () => {
    expect(mapErrors(JSON.parse(readFileSync(privatePath, 'utf8')), catalog, false)).toEqual([]);
  });

  it('covers every eager module with the first matching rule and at least 95% explicit bytes', () => {
    const model = buildSourceModel(resolve(helper.REPO_ROOT, 'src/main.ts'), helper,
      { webRoot: helper.REPO_ROOT, privateRoot }, { metric: PIN_METRIC }) as { modules: SourceModule[] };
    const maps = loadClassMaps([publicPath, ...(helper.HAS_PRIVATE ? [privatePath] : [])]) as { rules: Rule[] };
    const result = coverage(model.modules, maps.rules, helper.HAS_PRIVATE);
    if (!helper.HAS_PRIVATE) {
      console.info(`[9.4] Private sibling absent: private ids skipped (${result.skipped.length}); public ids checked.`);
    }
    console.info(`[9.4] Explicit eager source bytes: ${result.explicitBytes}/${result.totalBytes} (${(result.share * 100).toFixed(2)}%)`);
    expect(result.unmatched.length, `Unmatched eager ids (up to 30):\n${result.unmatched.slice(0, 30).join('\n')}`).toBe(0);
    expect(result.conflicts, 'dead-or-duplicate requires knownDuplicate: true; dead evidence belongs to report classification.conflicts').toEqual([]);
    expect(result.totalBytes).toBeGreaterThan(0);
    expect(result.share).toBeGreaterThanOrEqual(0.95);
  }, 120_000); // Builds the source model of the whole start graph, gzip per file included (~19 s remote).

  it('rejects unknown seams with the offending rule in the message', () => {
    const rule: Rule = { pattern: 'src/x.ts', class: 'new-seam', seam: 'unknown', reason: 'Fixture' };
    expect(mapErrors({ catalog: ['2.2'], rules: [rule] }, ['2.2'], true))
      .toEqual([`Unknown seam: ${JSON.stringify(rule)}`]);
  });

  it('rejects private patterns and private source substrings in public maps', () => {
    const pattern = ['private', 'src', 'x.ts'].join('/');
    const rule: Rule = { pattern, class: 'stays', reason: 'Fixture' };
    expect(mapErrors({ catalog: [], rules: [rule] }, [], true))
      .toEqual([`Private pattern in public map: ${JSON.stringify(rule)}`]);
    expect(publicTextErrors(JSON.stringify({ rules: [rule] }))).toHaveLength(1);
  });

  it('reports unmatched module ids', () => {
    expect(coverage([{ id: 'src/unmatched.ts', bytes: 10 }], [], true).unmatched)
      .toEqual(['src/unmatched.ts']);
  });

  it('uses first match, excludes fallback bytes and requires duplicate evidence', () => {
    const modules = [{ id: 'src/x.ts', bytes: 95 }, { id: 'src/y.ts', bytes: 5 }];
    const rules: Rule[] = [
      { pattern: 'src/x.ts', class: 'dead-or-duplicate', reason: 'Fixture', knownDuplicate: true },
      { pattern: 'src/**', class: 'stays', reason: 'Fallback', fallback: true },
    ];
    expect(coverage(modules, rules, true)).toMatchObject({ share: 0.95, conflicts: [], unmatched: [] });
    expect(coverage(modules, [{ ...rules[0], knownDuplicate: false }, rules[1]], true).conflicts)
      .toEqual(['src/x.ts']);
  });
});
