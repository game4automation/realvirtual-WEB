// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { RvDocument } from '../src/core/ops/rv-document';
import { setActiveAssetContext, type ActiveAssetContext } from '../src/core/editor/active-asset-store';
import { macroBookOf, macroJobs, macroRecorder, RV_MACRO_SCHEMA } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { hasMacroEditor, replayMacro } from '../src/plugins/mcp-bridge/rv-mcp-macro-replay';
const viewer = { modes: { activeMode: 'hmi' }, selectionManager: {
  getSnapshot: () => ({ selectedPaths: [] }),
} } as unknown as RVViewer;
let doc: RvDocument;
let off: () => void;
let onRun: (signal?: AbortSignal) => Promise<void>;
beforeEach(() => {
  doc = new RvDocument({ id: 'awaitable-replay', name: 'test', mode: 'asset', executor: {
    async applyForward() {}, async applyInverse() {},
  } });
  setActiveAssetContext({ viewer, doc: { id: doc.id, name: doc.name, document: doc,
    whenIdle: () => doc.whenIdle() } as unknown as ActiveAssetContext['doc'] });
  onRun = async () => {};
  off = commandRegistry.register({ id: 'replayFixture.set', label: 'Set', scope: 'none',
    readOnly: false, available: true, unavailableReason: '', macro: true, cancellable: true,
    argsSchema: {}, impl: async () => ({ enabled: () => true, run: ctx => onRun(ctx.signal) }) });
  macroBookOf(doc).macros.set('example', { $schema: RV_MACRO_SCHEMA, name: 'example', document: { name: 'test' },
    steps: [{ kind: 'command', command: 'replayFixture.set', args: {}, result: { status: 'ok' },
      note: { author: 'agent', reason: 'fixture', source: 'test', confidence: 'observed' }, at: new Date(0).toISOString() }] });
});
afterEach(() => { off(); macroRecorder._resetForTest(); macroJobs._resetForTest(); setActiveAssetContext(null); doc.dispose(); });
it('replays without registering a job, even inside another job on the document', async () => {
  macroJobs.create('execute', 'test.run', doc.id, 1);
  const before = macroJobs.list();
  expect(hasMacroEditor(viewer)).toBe(true);
  expect(await replayMacro(viewer, 'example', { signal: new AbortController().signal }))
    .toMatchObject({ ok: true, lines: [{ status: 'noop' }] });
  expect(macroJobs.list()).toEqual(before);
});
it('reports an unknown macro', async () => {
  expect(await replayMacro(viewer, 'missing', { signal: new AbortController().signal }))
    .toMatchObject({ ok: false, reason: expect.stringContaining('missing') });
});
it('returns no-editor without an open document', async () => {
  setActiveAssetContext(null);
  expect(hasMacroEditor(viewer)).toBe(false);
  expect(await replayMacro(viewer, 'example', { signal: new AbortController().signal })).toBe('no-editor');
});
it('forwards abort into the executing line and reports aborted', async () => {
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let reached = false;
  onRun = signal => new Promise<void>(resolve => {
    signal!.addEventListener('abort', () => { reached = true; resolve(); }, { once: true });
    entered();
  });
  const controller = new AbortController();
  const pending = replayMacro(viewer, 'example', { signal: controller.signal });
  await started;
  controller.abort();
  expect(await pending).toMatchObject({ ok: false, reason: 'aborted', lines: [{ reason: 'aborted' }] });
  expect(reached).toBe(true);
});
it('honours an already aborted signal before executing a line', async () => {
  const controller = new AbortController(); controller.abort();
  expect(await replayMacro(viewer, 'example', { signal: controller.signal }))
    .toMatchObject({ ok: false, reason: 'aborted', lines: [] });
});
