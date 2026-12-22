// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { RvDocument } from '../src/core/ops/rv-document';
import { macroBookOf, MacroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';

const load = vi.hoisted(() => ({ attempts: 0 }));
vi.mock('../src/plugins/mcp-bridge/rv-mcp-macro-point-pose', () => {
  load.attempts++;
  throw new Error('Point pose helper chunk failed to load');
});

it.each(['editor.transform', 'editor.zeroPosition', 'editor.rotate90', 'editor.toGround'])(
  '%s reports a helper load failure as a failed line and keeps the recorder usable', async (command) => {
    const viewer = { modes: { activeMode: 'editor' }, markShadowsDirty() {} } as unknown as RVViewer;
    const registry = new CommandRegistry(); registry.attachViewer(viewer);
    const recorder = new MacroRecorder();
    const doc = new RvDocument({ id: 'load-failure', name: 'D', mode: 'scene', executor: {
      async applyForward() {}, async applyInverse() {},
    } });
    const run = vi.fn(async () => ({ ok: true }));
    const impl = { enabled: () => true as const, resolveArgs: (_ctx: unknown, args: unknown) => args, run };
    for (const id of [command, 'test.unrelated']) registry.register({ id, label: id, readOnly: false,
      scope: 'none', available: true, unavailableReason: 'Unavailable', macro: true, argsSchema: {}, impl: async () => impl });
    try {
      recorder.start(doc, macroBookOf(doc), 'Load failure', { name: 'D' });
      const step = (id: string) => runCommandStep({ command: id, args: {}, registry, recorder, doc, viewer });
      const attempts = load.attempts;
      expect((await step('test.unrelated')).result.ok).toBe(true);
      expect(load.attempts).toBe(attempts);
      const failed = await step(command);
      expect(load.attempts).toBeGreaterThan(0);
      // Vitest wraps a throwing mock factory; the import error keeps the chunk failure as its cause.
      const importFailure = await import('../src/plugins/mcp-bridge/rv-mcp-macro-point-pose').catch((error: unknown) => error);
      expect(importFailure).toBeInstanceOf(Error);
      expect(importFailure).toMatchObject({ cause: { message: 'Point pose helper chunk failed to load' } });
      const reason = (importFailure as Error).message;
      expect(failed.result).toMatchObject({ ok: false, kind: 'threw' });
      expect(failed.result).toMatchObject({ reason });
      expect(failed.outcome).toMatchObject({ status: 'failed', kind: 'threw', reason });
      expect(failed.recorded).toBe(true); expect(failed.step).toBe(1);
      expect(run).toHaveBeenCalledTimes(1); // Failed to load before executing the point edit.
      expect((await step('test.unrelated')).result.ok).toBe(true);
      expect(recorder.active?.steps).toBe(1);
      const lines = recorder.stop()!.macro.steps;
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ command, result: { status: 'failed', kind: 'threw', reason } });
      const ikConfigurations = [{ path: 'Cell/Point', configuration: { solver: 'pieper' as const, branch: 0 } }];
      const replay = await runCommandStep({ command, args: {}, registry, recorder, doc, viewer, record: false, ikConfigurations });
      expect(replay.outcome).toMatchObject({ status: 'failed', kind: 'threw', reason });
      const afterReplay = load.attempts;
      expect((await runCommandStep({ command: 'test.unrelated', args: {}, registry, recorder, doc, viewer, record: false, ikConfigurations })).result.ok).toBe(true);
      expect(load.attempts).toBe(afterReplay);
    } finally { recorder._resetForTest(); doc.dispose(); }
  },
);
