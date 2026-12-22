// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { registrationViolations, scanCommandRegistrations, type Registrations } from './helpers/command-registration-scan';
import { codeBytes, eagerGraphPaths, REPO_ROOT } from './helpers/static-import-graph';
// @ts-expect-error -- plain Node .mjs implementation has no declarations.
import { PIN_METRIC } from '../scripts/lib/eager-metric.mjs';

const root = resolve(REPO_ROOT, 'tests/fixtures/command-registration-scan');
function check(entry: string, legacy: Registrations = {}, allowed: string[] = []) {
  const graph = eagerGraphPaths(resolve(root, entry), { metric: PIN_METRIC });
  const modules = scanCommandRegistrations(graph, root);
  return { modules, errors: registrationViolations(graph, modules, legacy, allowed, root) };
}

describe('command registration scan', () => {
  it('rejects a direct value dependency and measures its exclusive code bytes', () => {
    const { modules, errors } = check('eager.ts');
    expect(modules).toEqual({ 'eager.ts': ['./implementation'] });
    const bytes = codeBytes(resolve(root, 'implementation.ts'));
    expect(bytes).toBeGreaterThan(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`src/eager.ts registers commands in the startup graph and value-imports './implementation' (${bytes} B exclusive)`);
    expect(errors[0]).toContain('move code behind impl: () => import(...)');
  });

  it('still rejects a shared helper even when another importer keeps it eager', () => {
    expect(check('shared.ts').errors[0]).toContain("'./implementation' (0 B exclusive)");
  });

  it('allows only explicitly approved value targets for new modules', () => {
    expect(check('eager.ts', {}, ['implementation.ts']).errors).toEqual([]);
  });

  it('recognises typed parameters and ignores type-only imports and lazy implementations', () => {
    expect(check('lazy.ts')).toEqual({ modules: { 'lazy.ts': [] }, errors: [] });
  });

  it('recognises structural signatures and the feature loader’s unknown descriptor seam', () => {
    expect(check('structural.ts').modules).toEqual({ 'structural.ts': [] });
    expect(check('feature.ts').modules).toEqual({ 'feature.ts': [] });
    expect(check('foreign.ts').modules).toEqual({});
  });

  it('follows a renamed descriptor factory into a generic plugin registration', () => {
    expect(check('plugin.ts').modules).toEqual({
      'plugin.ts': ['./descriptors'], 'descriptors.ts': ['./implementation'],
    });
    expect(check('descriptors.ts').modules).toEqual({});
  });

  it('recognises a named structural registry in a forEach callback', () => {
    expect(check('named.ts').modules).toEqual({
      'named.ts': ['./descriptors'], 'descriptors.ts': ['./implementation'],
    });
  });

  it('allows a legacy module to lose imports but never to gain one, even an approved target', () => {
    expect(check('lazy.ts', { 'lazy.ts': ['./implementation'] }).errors).toEqual([]);
    expect(check('eager.ts', { 'eager.ts': ['./implementation'] }).errors).toEqual([]);
    expect(check('eager.ts', { 'eager.ts': [] }, ['implementation.ts']).errors[0])
      .toContain("frozen legacy module src/eager.ts gained a value import './implementation'");
  });

  it('requires removing entries that left the graph or stopped registering commands', () => {
    const { errors } = check('foreign.ts', { 'lazy.ts': [], 'foreign.ts': [] });
    expect(errors).toHaveLength(2);
    for (const error of errors) expect(error).toContain('aus der Basisliste streichen');
  });
});
