// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { C4_COMMAND_IDS, createC4CommandDescriptors, ensureC4CommandsRegistered } from '../src/core/hmi/c4-command-descriptors';
import { registerC4Impls } from '../src/core/hmi/c4-command-impl';
import { callClassOf, commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';

describe('open CODESYS 4 commands', () => {
  it('answers unavailable for every caller and mode when the build has no commercial tier', async () => {
    for (const mode of ['editor', 'viewer', 'planner']) for (const origin of ['ui', 'mcp', 'shortcut'] as const) {
      const registry = new CommandRegistry();
      for (const d of createC4CommandDescriptors({ available: false })) registry.register(d);
      const viewer = { modes: { activeMode: mode } } as RVViewer;
      for (const id of C4_COMMAND_IDS) {
        expect(registry.enabled(id, {}, viewer)).toEqual({ reason: 'unavailable' });
        expect(await registry.prepare(id, { handle: null, selection: [] }, {}, viewer))
          .toMatchObject({ ok: false, kind: 'unavailable', reason: 'unavailable' });
        expect(await registry.execute(id, {}, { viewer, origin }))
          .toEqual({ ok: false, kind: 'unavailable', reason: 'unavailable' });
      }
    }
  });
  it('answers unavailable when the viewer does not declare the commercial plc feature', async () => {
    const registry = new CommandRegistry();
    for (const d of createC4CommandDescriptors({ available: true })) registry.register(d);
    const viewer = { modes: { activeMode: 'editor' } } as RVViewer;
    for (const id of C4_COMMAND_IDS) expect(await registry.execute(id, {}, { viewer, origin: 'mcp' }))
      .toMatchObject({ ok: false, reason: 'unavailable' });
  });
  it('registers once and pins classes, scopes and generic-door classification', () => {
    const registry = new CommandRegistry();
    ensureC4CommandsRegistered(registry); ensureC4CommandsRegistered(registry);
    expect(registry.list()).toHaveLength(6); // four c4.* plus the two connect.codesys4Source* commands
    const classify = (id: string) => { const d = registry.get(id); return d && commandClassOf(d); };
    for (const [id, cls] of [['c4.generate', 'edit'], ['c4.build', 'sim'], ['c4.load', 'destructive'], ['c4.status', 'read']] as const) {
      expect(registry.get(id)).toMatchObject({ toolClass: cls, scope: 'none', macro: false, readOnly: cls === 'read' });
      const step = { command: id };
      expect(callClassOf('web_execute', step, classify, () => undefined, 'edit')).toBe(cls);
      expect(callClassOf('web_execute', { kwargs: JSON.stringify(step) }, classify, () => undefined, 'edit')).toBe(cls);
      expect(callClassOf('web_batch', { steps: [step] }, classify, () => undefined, 'edit')).toBe(cls);
    }
    expect(callClassOf('web_query', { command: 'c4.status' }, classify, () => undefined, 'edit')).toBe('read');
    for (const id of ['c4.build', 'c4.load']) expect(registry.get(id)!.timeoutMs).toBeGreaterThan(120_000);
  });
  it('ensures the plc feature with the command trigger, then runs the implementation Private registered', async () => {
    const registry = new CommandRegistry();
    for (const d of createC4CommandDescriptors({ available: true })) registry.register(d);
    const run = vi.fn(() => ({ lastBuild: null }));
    const viewer = { modes: { activeMode: 'viewer' } } as unknown as RVViewer;
    const ensure = vi.fn(async () => { registerC4Impls(viewer, { 'c4.status': { enabled: () => true as const, run } as never }); });
    (viewer as unknown as { features: unknown }).features = { isDeclared: (id: string) => id === 'plc', ensure };
    expect(await registry.execute('c4.status', {}, { viewer, origin: 'mcp' }))
      .toEqual({ ok: true, value: { lastBuild: null } });
    expect(ensure).toHaveBeenCalledExactlyOnceWith('plc', 'command:c4.status');
    expect(run).toHaveBeenCalledTimes(1);
  });
});
