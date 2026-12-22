// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { getViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { initializeViewBoot } from '../src/core/rv-view-boot';
import type { RVViewer } from '../src/core/rv-viewer';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { createTrainingCommandDescriptors, ensureTrainingCommandsRegistered, TRAINING_COMMAND_IDS } from '../src/core/hmi/training-command-descriptors';
import { callClassOf, commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';

describe('open training command descriptors', () => {
  it('answers unavailable without loading Private, for every caller and mode', async () => {
    for (const mode of ['editor', 'viewer', 'planner']) for (const origin of ['ui', 'mcp', 'shortcut'] as const) {
      const registry = new CommandRegistry();
      const load = vi.fn(async () => ({ impls: {} }));
      for (const descriptor of createTrainingCommandDescriptors({ available: false, load })) registry.register(descriptor);
      const viewer = { modes: { activeMode: mode } } as unknown as RVViewer;
      initializeViewBoot(viewer, { restricted: false, entry: 'Case' });
      expect(getViewLockPolicy()).toEqual({});
      for (const id of TRAINING_COMMAND_IDS) {
        expect(registry.enabled(id, { name: 'Case' }, viewer)).toEqual({ reason: 'unavailable' });
        expect(await registry.prepare(id, { handle: null, selection: [] }, { name: 'Case' }, viewer)).toMatchObject({ ok: false, kind: 'unavailable', reason: 'unavailable' });
        expect(await registry.execute(id, { name: 'Case' }, { viewer, origin }))
          .toEqual({ ok: false, kind: 'unavailable', reason: 'unavailable' });
      }
      expect(load).not.toHaveBeenCalled();
    }
  });
  it('an empty stub still answers unavailable if the capability flag is wrong', async () => {
    const registry = new CommandRegistry();
    for (const descriptor of createTrainingCommandDescriptors({ available: true, load: async () => ({ impls: {} }) })) registry.register(descriptor);
    const viewer = { modes: { activeMode: 'editor' } } as RVViewer;
    setActiveAssetContext({ viewer, doc: { id: 'stub-document' } as never });
    try {
      for (const id of TRAINING_COMMAND_IDS) expect(await registry.execute(id, {}, { viewer, origin: 'mcp' }))
        .toEqual({ ok: false, kind: 'unavailable', reason: 'unavailable' });
    } finally { setActiveAssetContext(null); }
  });
  it('registers once, classifies the query as read and activation as sim through the generic door', () => {
    const registry = new CommandRegistry();
    ensureTrainingCommandsRegistered(registry); ensureTrainingCommandsRegistered(registry);
    expect(registry.list()).toHaveLength(6);
    const classify = (id: string) => { const descriptor = registry.get(id); return descriptor && commandClassOf(descriptor); };
    expect(classify('scenario.list')).toBe('read');
    expect(classify('ioModule.generateFromSignals')).toBe('edit');
    expect(classify('trainingLock.setTeacherPassword')).toBe('edit');
    expect(classify('trainingLock.createTeacherLink')).toBe('edit');
    expect(classify('trainingLock.unlock')).toBe('read');
    expect(registry.get('trainingLock.setTeacherPassword')?.sensitiveArgs).toEqual(['password']);
    expect(registry.get('trainingLock.unlock')?.sensitiveArgs).toEqual(['password']);
    expect(registry.get('trainingLock.createTeacherLink')?.sensitiveResult).toBe(true);
    expect(registry.get('ioModule.generateFromSignals')).toMatchObject({ macro: true, scope: 'editor', undoLabel: 'Generate IO modules' });
    expect(registry.get('scenario.list')!.readOnly).toBe(true);
    expect(registry.get('scenario.activate')!.readOnly).toBe(false);
    expect(registry.get('scenario.activate')!.macro).not.toBe(true);
    const args = { command: 'scenario.activate', args: { name: 'Case' } };
    expect(callClassOf('web_execute', args, classify, () => undefined, 'edit')).toBe('sim');
    expect(callClassOf('web_execute', { kwargs: JSON.stringify(args) }, classify, () => undefined, 'edit')).toBe('sim');
    expect(callClassOf('web_batch', { steps: [args] }, classify, () => undefined, 'edit')).toBe('sim');
    expect(callClassOf('web_query', { command: 'scenario.list' }, classify, () => undefined, 'edit')).toBe('read');
  });
});
