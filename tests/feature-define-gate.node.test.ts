// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FeatureLoader, type FeatureDefinition } from '../src/core/rv-feature-loader';
import { importFormatRegistry } from '../src/core/import/rv-import-formats';
import { exportProviderRegistry } from '../src/core/export/rv-export-provider';

const id = 'define-gate-probe';
const definition = (gate?: string): FeatureDefinition => ({
  id, label: id, gate, activation: ['mode:probe'], origin: 'core',
  load: vi.fn(async () => ({ activate() {} })),
});

describe('define-time release gates', () => {
  beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['open']); });
  afterEach(() => {
    importFormatRegistry.removeOwner(id);
    exportProviderRegistry.removeOwner(id);
    vi.unstubAllGlobals();
  });

  it('withdraws an existing declaration, including its registries and mode guards', async () => {
    const off = vi.fn();
    const registerEnterGuard = vi.fn(() => off);
    const loader = new FeatureLoader({ modes: { registerEnterGuard } } as unknown as ConstructorParameters<typeof FeatureLoader>[0]);
    const def: FeatureDefinition = {
      ...definition('open'),
      importFormats: [{ id, label: id, extensions: ['probe'], killSwitch: { key: 'rv.import.probe', off: ['off'] } }],
      exports: [{ id, label: id, order: 10 }],
    };
    const hasFormat = () => importFormatRegistry.raw().some(([owner]) => owner === id);
    loader.define(def);
    expect(loader.isOnDemand(id)).toBe(true);
    expect(hasFormat()).toBe(true);
    expect(exportProviderRegistry.owners.has(id)).toBe(true);
    loader.define({ ...def, gate: 'closed' });
    expect(loader.isDeclared(id)).toBe(false);
    expect(loader.statuses()).toEqual([]);
    expect(hasFormat()).toBe(false);
    expect(exportProviderRegistry.owners.has(id)).toBe(false);
    expect(registerEnterGuard).toHaveBeenCalledOnce();
    expect(off).toHaveBeenCalledOnce();
    await loader.ensureForTrigger('mode:probe');
    expect(def.load).not.toHaveBeenCalled();
  });

  it('forgets the order even when withdrawal triggers a status refresh before removal', () => {
    const loader = new FeatureLoader(null);
    loader.define({ ...definition(), exports: [{ id, label: id, order: 10 }] });
    const off = exportProviderRegistry.onChange(() => loader.define({ ...definition(), id: 'during' }));
    try {
      loader.define(definition('closed'));
    } finally { off(); }
    loader.define({ ...definition(), id: 'after' });
    loader.define(definition());
    expect(loader.statuses().map(row => row.id)).toEqual(['during', 'after', id]);
  });

  it('removes all parked copies but preserves unrelated ids and their places', () => {
    const loader = new FeatureLoader(null);
    for (const owner of ['one', 'two']) {
      loader._owner = owner;
      loader.define(definition());
      loader.define({ ...definition(), id: owner });
      loader.withdrawOwner(owner);
    }
    loader._owner = undefined;
    loader.define(definition('closed'));
    loader.restoreOwner('two');
    loader.restoreOwner('one');
    expect(loader.isDeclared(id)).toBe(false);
    loader.define(definition());
    expect(loader.statuses().map(row => row.id)).toEqual(['one', 'two', id]);
  });

  it('removes a live activation and permits a later ungated definition', async () => {
    const loader = new FeatureLoader({} as ConstructorParameters<typeof FeatureLoader>[0]);
    loader.define(definition());
    await loader.ensure(id, 'mode:probe');
    expect(loader.isActive(id)).toBe(true);
    loader.define(definition('closed'));
    expect(loader.isActive(id)).toBe(false);
    loader.define(definition());
    expect(loader.statuses()).toMatchObject([{ id, state: 'declared' }]);
  });

  it('erases standalone startup status and publishes no transient, success or failure row while hidden', async () => {
    const loader = new FeatureLoader(null);
    await loader.recordStartup(id, async () => {});
    expect(loader.isActive(id)).toBe(true);
    loader.define(definition('closed'));
    expect(loader.statuses()).toEqual([]);
    const publish = vi.fn();
    loader.subscribe(publish);
    const run = vi.fn(async () => {});
    await loader.recordStartup(id, run);
    expect(run).toHaveBeenCalledOnce();
    const failure = new Error('adapter failed');
    await expect(loader.recordStartup(id, async () => { throw failure; })).rejects.toBe(failure);
    expect(publish).not.toHaveBeenCalled();
    expect(loader.isDeclared(id)).toBe(false);
    await loader.recordStartup('other', async () => {});
    expect(loader.isActive('other')).toBe(true);
  });

  it('omits startup measurements and debug output when the adapter closes the gate', async () => {
    const loader = new FeatureLoader(null);
    const measure = vi.spyOn(performance, 'measure');
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      await loader.recordStartup(id, async () => loader.define(definition('closed')));
      expect(measure).not.toHaveBeenCalledWith(`rv:feature.${id}`, expect.anything());
      expect(debug).not.toHaveBeenCalledWith(expect.stringContaining(`[feature] ${id} ← startup`));
    } finally {
      measure.mockRestore();
      debug.mockRestore();
    }
  });

  it('rechecks suppression after run, including a failed adapter', async () => {
    const loader = new FeatureLoader(null);
    await loader.recordStartup(id, async () => {
      expect(loader.statuses()).toMatchObject([{ state: 'loading' }]);
      loader.define(definition('closed'));
    });
    expect(loader.statuses()).toEqual([]);
    await expect(loader.recordStartup(id, async () => {
      loader.define(definition('open'));
      throw new Error('released failure');
    })).rejects.toThrow('released failure');
    expect(loader.statuses()).toMatchObject([{ id, state: 'failed' }]);
  });

  it.each(['open', undefined])('resumes publication when run defines the stub with gate %s', async gate => {
    const loader = new FeatureLoader(null);
    loader.define(definition('closed'));
    await loader.recordStartup(id, async () => {
      expect(loader.statuses()).toEqual([]);
      loader.define(definition(gate));
    });
    expect(loader.statuses()).toMatchObject([{ id, state: 'declared' }]);
    await loader.recordStartup(id, async () => {
      expect(loader.statuses()).toMatchObject([{ id, state: 'loading' }]);
    });
  });
});

const root = fileURLToPath(new URL('../', import.meta.url));
const { gates } = JSON.parse(readFileSync(join(root, 'release-gates.json'), 'utf8'));

function unknownGates(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const errors: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
      && node.name.text === 'gate' && ts.isStringLiteralLike(node.initializer)
      && !Object.hasOwn(gates, node.initializer.text)) {
      errors.push(`${file}: ${node.initializer.text}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return errors;
}

it('checks literal release gates in every available register tree', () => {
  const example = "features.define({gate: 'library.selector', label: 'ignore'}); // gate: 'comment'";
  expect(unknownGates('sample.ts', example)).toEqual([]);
  expect(unknownGates('sample.ts', example.replace('library.selector', 'missing.probe'))).toEqual(['sample.ts: missing.probe']);
  const dirs = [join(root, 'src/features')];
  const sibling = join(root, '../realvirtual-WebViewer-Private~/src/features');
  if (existsSync(sibling)) dirs.push(sibling);
  const files = dirs.flatMap(dir => readdirSync(dir).filter(name => name.endsWith('.register.ts')).map(name => join(dir, name)));
  expect(files.length).toBeGreaterThan(0);
  expect(files.flatMap(file => unknownGates(file, readFileSync(file, 'utf8')))).toEqual([]);
});
