// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import type { RVViewer } from '../src/core/rv-viewer';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';

afterEach(() => { clearAllProblems(); vi.restoreAllMocks(); });

describe('open feature trigger contract (plugins 10, plan-2659)', () => {
  it('loads arbitrary subscribers only, shares concurrent activation, and is idempotent', async () => {
    const viewer = {} as RVViewer;
    const features = new FeatureLoader(viewer);
    const activate = vi.fn();
    const load = vi.fn(async () => ({ activate }));
    for (const id of ['fake-one', 'fake-two']) features.define({
      id, label: id, origin: 'core', activation: ['command:import.open', 'mode:editor'], load,
    });
    const unrelated = vi.fn(async () => ({ activate: vi.fn() }));
    features.define({ id: 'fake-other', label: 'Other', origin: 'core', activation: ['command:other'], load: unrelated });
    await features.ensureForTrigger('command:missing');
    expect(load).not.toHaveBeenCalled();
    await Promise.all([features.ensureForTrigger('command:import.open'), features.ensureForMode('editor')]);
    await features.ensureForTrigger('command:import.open');
    expect(load).toHaveBeenCalledTimes(2);
    expect(activate).toHaveBeenCalledTimes(2);
    expect(activate).toHaveBeenCalledWith(viewer);
    expect(unrelated).not.toHaveBeenCalled();
  });

  it('distinguishes real definitions from successful and failed startup status rows', async () => {
    const features = new FeatureLoader({} as RVViewer);
    await features.recordStartup('fake-skipped', async () => {});
    await expect(features.recordStartup('fake-failed', async () => { throw new Error('startup'); })).rejects.toThrow('startup');
    for (const id of ['fake-skipped', 'fake-failed']) {
      expect(features.isDeclared(id)).toBe(true);
      expect(features.isOnDemand(id)).toBe(false);
    }
    await features.recordStartup('fake-lazy', async () => features.define({
      id: 'fake-lazy', label: 'Lazy', origin: 'core', activation: ['command:import.open'],
      load: async () => ({ activate() {} }),
    }));
    expect(features.isOnDemand('fake-lazy')).toBe(true);
    expect(features.isActive('fake-lazy')).toBe(false);
    await features.ensureForTrigger('command:import.open');
    expect(features.isOnDemand('fake-lazy')).toBe(true);
    expect(features.isActive('fake-lazy')).toBe(true);
    expect(features.isOnDemand('absent')).toBe(false);
  });

  it('preserves sequential failure, Problems reporting, and retry for mode and command triggers', async () => {
    const features = new FeatureLoader({} as RVViewer);
    const load = vi.fn().mockRejectedValueOnce(new Error('chunk unavailable')).mockResolvedValue({ activate() {} });
    const later = vi.fn(async () => ({ activate() {} }));
    features.define({ id: 'fake-first', label: 'First', origin: 'core', activation: ['mode:editor', 'command:import.open'], load });
    features.define({ id: 'fake-later', label: 'Later', origin: 'core', activation: ['mode:editor', 'command:import.open'], load: later });
    await expect(features.ensureForMode('editor')).rejects.toThrow('chunk unavailable');
    expect(later).not.toHaveBeenCalled();
    expect(getProblems().find(p => p.id === 'feature-load-failed:fake-first')?.action?.commandId).toBe('feature.retry');
    await features.ensureForTrigger('command:import.open');
    expect(later).toHaveBeenCalledOnce();
    expect(getProblems()).toEqual([]);
  });

  it('DES mode still awaits real preloadAll preparation, including when no feature declares the mode', async () => {
    const features = new FeatureLoader({ on: () => () => {} } as unknown as RVViewer);
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const preload = vi.fn(() => gate);
    features.addRunHook('fake-preparation', { preload, prepare() {} });
    const preloadAll = vi.spyOn(features, 'preloadAll');
    let done = false;
    const entering = features.ensureForMode('des').then(() => { done = true; });
    await vi.waitFor(() => expect(preload).toHaveBeenCalledOnce());
    expect(preloadAll).toHaveBeenCalledOnce();
    expect(done).toBe(false);
    finish();
    await entering;
    expect(features.runCodeReady).toBe(true);
    await features.ensureForMode('des');
    expect(preloadAll).toHaveBeenCalledOnce();
  });

  it('the generic loader methods contain no feature ids or private import targets', () => {
    const text = readFileSync(new URL('../src/core/rv-feature-loader.ts', import.meta.url), 'utf8');
    const source = ts.createSourceFile('loader.ts', text, ts.ScriptTarget.Latest, true);
    const methods: ts.MethodDeclaration[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isMethodDeclaration(node) && ['ensureForTrigger', 'isOnDemand'].includes(node.name.getText(source))) methods.push(node);
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(methods).toHaveLength(2);
    for (const method of methods) {
      const literals: string[] = [];
      const strings = (node: ts.Node): void => {
        if (ts.isStringLiteral(node)) literals.push(node.text);
        ts.forEachChild(node, strings);
      };
      strings(method);
      expect(literals).toEqual([]);
    }
  });
});
