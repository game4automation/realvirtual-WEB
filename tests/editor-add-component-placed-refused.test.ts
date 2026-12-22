// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// @rv-requires-private: exercises the real editor command through the registry.
import { afterEach, describe, expect, it } from 'vitest';
import '../src/core/engine/rv-tool-seat';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { bindFixture, enterEditor } from './helpers/bind-admission-fixture';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { macroBookOf, macroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { clearAllProblems } from '../src/core/hmi/problems-store';
import { CELL_REF_NODE_ID, OUTER_URL, SLIDE_NODE_ID, jsonNodes } from './helpers/nested-placement-fixture';
import {
  MACHINE_REF_NODE_ID, NESTED_DOC_URL, openEditorDocument, openEditorDocumentBytes,
  type EditorDocumentHarness,
} from './helpers/editor-document-harness';

const opened: EditorDocumentHarness[] = [];
async function session(url = OUTER_URL) {
  const h = await openEditorDocument(url, { mode: 'deferred' });
  opened.push(h);
  h.doc.suspendAutosave();
  h.viewer.modes.register({ id: 'editor', label: 'Editor', runtime: 'detached' });
  h.viewer.modes.setMode('editor');
  setActiveAssetContext({ viewer: h.viewer, doc: h.doc });
  commandRegistry.attachViewer(h.viewer);
  ensureEditorCommandsRegistered();
  await commandRegistry.preload(['editor.addComponent', 'editor.setField']);
  return h;
}
function save(h: EditorDocumentHarness) {
  return exportAssetGlb(h.root, h.doc.name, undefined, undefined, { registry: h.viewer.registry!, macros: null });
}
afterEach(() => {
  macroRecorder._resetForTest();
  if (opened.length) {
    commandRegistry.attachViewer(undefined);
    setActiveAssetContext(null);
  }
  for (const h of opened.splice(0).reverse()) h.dispose();
  clearAllProblems();
});

describe('LOP #768: the editor bound to a scene document', () => {
  const boot = bindFixture();
  it('refuses before the shared scene guard and detached add can report success', async () => {
    const w = await boot();
    const doc = await enterEditor(w);
    expect(doc.document).toBe(w.store.document);
    let path: string | null = null;
    w.viewer.currentModelRoot!.traverse(node => {
      if (identityIdOf(node) === SLIDE_NODE_ID) path = w.viewer.registry!.getPathForNode(node);
    });
    expect(path).toBeTruthy();
    await commandRegistry.preload(['editor.addComponent']);
    macroRecorder.start(doc.document, macroBookOf(doc.document), 'bound-refusal', { name: doc.name });
    const history = doc.document.captureHistory();
    const seq = doc.document.changeSeq;
    const bytes = w.project.files.get('Layout2650.glb')!.slice();
    const args = { path, type: 'MotionAxis', propsJson: null };
    const enabled = commandRegistry.enabled('editor.addComponent', args, w.viewer);
    expect(enabled).toMatchObject({ kind: 'refused', details: { code: 'structural-in-reference' } });
    if (enabled === true) throw new Error('Expected a placement refusal');
    const outcome = await runCommandStep({ command: 'editor.addComponent', args, viewer: w.viewer });
    expect(outcome).toMatchObject({ result: { ok: false, kind: 'refused', reason: enabled.reason },
      outcome: { status: 'failed', kind: 'refused', reason: enabled.reason }, recorded: true, step: 1 });
    expect(macroRecorder.stop()!.macro.steps).toEqual([expect.objectContaining({
      command: 'editor.addComponent', args, result: { status: 'failed', kind: 'refused', reason: enabled.reason },
    })]);
    expect(doc.document.captureHistory()).toEqual({ ...history, metaDirty: true });
    expect(doc.document.changeSeq).toBe(seq);
    expect(w.project.files.get('Layout2650.glb')).toEqual(bytes);
    expect(w.viewer.registry!.getNode(path!)!.userData.realvirtual?.MotionAxis).toBeUndefined();
  }, 120_000);
});

describe('LOP #768: Add Component refuses placed content before dispatch', () => {
  it('recognizes placement ownership registered by occurrence without AssetReference extras', async () => {
    const h = await session();
    const reference = h.nodeById(CELL_REF_NODE_ID);
    delete reference.userData.realvirtual.AssetReference;
    expect(h.viewer.registry!.isReferenceNode(reference)).toBe(true);
    const path = h.pathOf(h.nodeById(SLIDE_NODE_ID));
    expect(commandRegistry.enabled('editor.addComponent', { path, type: 'ToolSeat', propsJson: null }, h.viewer))
      .toMatchObject({ kind: 'refused', details: { code: 'structural-in-reference', nodePath: path } });
  }, 60_000);

  it.each([OUTER_URL, NESTED_DOC_URL])('records direct/nested placement refusals as failed without component data or a history step (%s)', async url => {
    const h = await session(url);
    const node = h.nodeById(SLIDE_NODE_ID);
    const path = h.pathOf(node);
    const beforeBytes = new Uint8Array(await save(h));
    const book = macroBookOf(h.doc.document);
    macroRecorder.start(h.doc.document, book, 'refused-add', { name: h.doc.name });
    const before = h.doc.document.captureHistory();
    const seq = h.doc.document.changeSeq;
    const failedLines = [];
    for (const type of ['ToolSeat', 'MotionAxis', 'WebPhysicsZone']) {
      const args = { path, type, propsJson: null };
      const enabled = commandRegistry.enabled('editor.addComponent', args, h.viewer);
      expect(enabled).toMatchObject({ kind: 'refused', details: { code: 'structural-in-reference', nodePath: path } });
      if (enabled === true) throw new Error('Expected a placement refusal');
      expect(enabled.reason).toContain('structure of a referenced asset');
      expect(enabled.reason).toContain('Open that asset');
      for (const origin of ['ui', 'shortcut'] as const) {
        expect(await commandRegistry.execute('editor.addComponent', args, { viewer: h.viewer, origin }))
          .toMatchObject({ ok: false, kind: 'refused', reason: enabled.reason });
      }
      const outcome = await runCommandStep({ command: 'editor.addComponent', args, viewer: h.viewer });
      expect(outcome).toMatchObject({ result: { ok: false, kind: 'refused', reason: enabled.reason },
        outcome: { status: 'failed', kind: 'refused', reason: enabled.reason }, recorded: true, step: failedLines.length + 1 });
      failedLines.push(expect.objectContaining({ command: 'editor.addComponent', args,
        result: { status: 'failed', kind: 'refused', reason: enabled.reason } }));
      expect(node.userData.realvirtual?.[type]).toBeUndefined();
    }
    expect(macroRecorder.stop()!.macro.steps).toEqual(failedLines);
    expect(h.doc.document.captureHistory()).toEqual({ ...before, metaDirty: true });
    expect(h.doc.document.changeSeq).toBe(seq);
    expect(h.doc.dirty).toBe(true); // The failed macro lines dirty metadata only.
    expect(new Uint8Array(await save(h))).toEqual(beforeBytes);
  }, 60_000);

  it('adds a component to an owned scene node as one undo step and one macro line', async () => {
    const h = await session();
    const path = await h.doc.createEmptyNode(null, 'Own');
    const node = h.viewer.registry!.getNode(path)!;
    const count = h.doc.document.opCount;
    macroRecorder.start(h.doc.document, macroBookOf(h.doc.document), 'owned-add', { name: h.doc.name });
    const outcome = await runCommandStep({ command: 'editor.addComponent',
      args: { path, type: 'ToolSeat', propsJson: null }, viewer: h.viewer });
    expect(outcome).toMatchObject({ result: { ok: true }, outcome: { status: 'ok' }, recorded: true });
    expect(macroRecorder.stop()!.macro.steps).toHaveLength(1);
    expect(h.doc.document.opCount).toBe(count + 1);
    expect(node.userData.realvirtual.ToolSeat).toBeDefined();
    await h.doc.undo();
    expect(node.userData.realvirtual.ToolSeat).toBeUndefined();
    await h.doc.redo();
    expect(node.userData.realvirtual.ToolSeat).toBeDefined();
  }, 60_000);

  it.each([OUTER_URL, NESTED_DOC_URL])('keeps setField overrides addressed on the outermost placement across save/reopen (%s)', async url => {
    const h = await session(url);
    const node = h.nodeById(SLIDE_NODE_ID);
    const args = { path: h.pathOf(node), componentType: 'Drive', fieldName: 'TargetSpeed', valueJson: '321' };
    macroRecorder.start(h.doc.document, macroBookOf(h.doc.document), 'field-override', { name: h.doc.name });
    const outcome = await runCommandStep({ command: 'editor.setField', args, viewer: h.viewer });
    expect(outcome).toMatchObject({ result: { ok: true }, outcome: { status: 'ok' }, recorded: true });
    expect(macroRecorder.stop()!.macro.steps).toHaveLength(1);
    const bytes = await save(h);
    const nested = url === NESTED_DOC_URL;
    const refId = nested ? MACHINE_REF_NODE_ID : CELL_REF_NODE_ID;
    const address = `${nested ? CELL_REF_NODE_ID : ''}#${SLIDE_NODE_ID}`;
    const nodes = jsonNodes(bytes) as Array<{ extras?: { realvirtual?: Record<string, unknown> } }>;
    const ref = nodes.find(n => n.extras?.realvirtual?.NodeId === refId);
    expect(ref?.extras?.realvirtual?.AssetOverrides).toMatchObject({
      byAddress: { [address]: { Drive: { TargetSpeed: 321 } } },
    });
    const reopened = await openEditorDocumentBytes('saved-placement.glb', bytes, { mode: 'deferred' });
    opened.push(reopened);
    expect(reopened.nodeById(SLIDE_NODE_ID).userData.realvirtual.Drive.TargetSpeed).toBe(321);
  }, 60_000);
});
