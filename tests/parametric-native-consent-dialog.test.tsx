// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { nativeDialog, closedNativeDialog, answerNativeDialog } from './helpers/native-consent-dialog';
import { nativeEditFixture } from './helpers/native-edit-fixture';
import { nativeByteDefinition, nativeByteGlb } from './helpers/native-byte-glb';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { NativeConsentHost } from '../src/core/hmi/NativeConsentHost';
import { NativeConsentList } from '../src/core/hmi/settings/NativeConsentList';
import { nativeGrants, listGrants, NATIVE_GRANTS_STORAGE_KEY } from '../src/core/project/rv-native-grants';
import { NATIVE_GRANT_LABELS_KEY } from '../src/core/project/rv-native-grant-labels';
import { nativeConsentKey } from '../src/core/engine/rv-native-consent-key';
import { intakeNativeGlb } from '../src/core/engine/rv-native-byte-intake';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { setAppConfig } from '../src/core/rv-app-config';
import { ORIGIN_MARKER_COOKIE } from '../src/core/hmi/connect-state';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { NATIVE_LOAD_CONSENT_MESSAGE } from '../src/core/project/rv-native-consent-protocol';
import { NATIVE_VIEWER_REGENERATE_MESSAGE, PARAMETRIC_SAVED_GEOMETRY_MESSAGE } from '../src/core/engine/rv-parametric-problems';
import { clearCadGlbCache } from '../src/core/import/rv-cad-glb-cache';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { getActiveAssetContext } from '../src/core/editor/active-asset-store';
import { regenerateNativeConsentFamilies } from '../src/core/editor/rv-native-consent-regenerate';
import { parseGlbSubtree } from '../src/core/engine/rv-glb-parse';
import { resolveFamilyInputs } from '../src/core/engine/rv-parametric-family';
import { disposeParametricTree } from '../src/core/engine/rv-parametric-resources';
import { registerNativeRuleRunner, type NativeRuleRunner } from '../src/core/engine/rv-parametric-native';
import type { Mesh } from 'three';
import { McpBridgePlugin } from '../src/plugins/mcp-bridge-plugin';
import { installFakeWebSocket } from './helpers/fake-websocket';
import { allocateDocumentOpenId } from '../src/core/engine/rv-document-open';
import { closeNativeOpening } from '../src/core/project/rv-native-opening-lifecycle';
import { answerConsent } from '../src/core/project/rv-native-grants';
import { codeFreeMainLoads } from '../src/core/project/rv-native-lifecycle-hooks';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { assetOpHeader } from '../src/core/editor/rv-asset-ops';

vi.mock('../src/core/editor/rv-native-consent-regenerate', { spy: true });

let actual: typeof import('../src/core/editor/rv-native-consent-regenerate');
beforeAll(async () => {
  // Resolve from this test file, after the static module graph has loaded.
  actual = await vi.importActual<typeof actual>('../src/core/editor/rv-native-consent-regenerate');
});

let world: Awaited<ReturnType<typeof nativeEditFixture>> | undefined, serial = 0;
let pureViewer: TestViewerHandle | undefined;
const code = () => `function generate() { /* native-dialog-${++serial} */ }`;
// Both fixture kinds have completed byte intake before the host is mounted.
const currentViewer = () => (world ?? pureViewer)!.viewer;
const dialog = () => nativeDialog(currentViewer());
const closedDialog = () => closedNativeDialog(currentViewer());
const answerDialog = (answer: string, click?: (element: HTMLElement) => unknown) =>
  answerNativeDialog(currentViewer(), answer, actual.regenerateNativeConsentFamilies, click);

// editor.setField resolves the commercial implementation lazily.
await import('@rv-private/plugins/asset-editor/editor-commands');
beforeEach(() => {
  localStorage.removeItem(NATIVE_GRANTS_STORAGE_KEY); localStorage.removeItem(NATIVE_GRANT_LABELS_KEY);
  setAppConfig({}); clearAllProblems();
  vi.mocked(regenerateNativeConsentFamilies).mockClear();
  document.cookie = `${ORIGIN_MARKER_COOKIE}=; Max-Age=0; Path=/`;
});
afterEach(() => {
  cleanup(); world?.dispose(); world = undefined; pureViewer?.dispose(); pureViewer = undefined;
  registerNativeRuleRunner(null); vi.restoreAllMocks(); clearAllProblems(); setAppConfig({});
  localStorage.removeItem(NATIVE_GRANTS_STORAGE_KEY); localStorage.removeItem(NATIVE_GRANT_LABELS_KEY);
  document.cookie = `${ORIGIN_MARKER_COOKIE}=; Max-Age=0; Path=/`;
});
function mount(w: Pick<NonNullable<typeof world>, 'viewer'>, settings = false) {
  return render(<RVViewerProvider value={w.viewer}><NativeConsentHost />{settings && <NativeConsentList />}</RVViewerProvider>);
}
async function fixture(bytes: ArrayBuffer) {
  await clearCadGlbCache();
  world = await nativeEditFixture(bytes);
  // The fixture provides the real build/assembly runner seam, not a feature
  // loader replacing it later with a commercial implementation.
  vi.spyOn(world.viewer.features, 'ensureForComponentTypes').mockResolvedValue(undefined);
  return world;
}
async function settled(w: NonNullable<typeof world>, count: number) {
  // answerDialog has awaited the actual regeneration promise, including hashes.
  expect(w.codes).toHaveLength(count);
  const pcs: Record<string, unknown>[] = [];
  w.viewer.currentModelRoot!.traverse(n => { if (n.userData.realvirtual?.ParametricComponent) pcs.push(n.userData.realvirtual.ParametricComponent); });
  expect(pcs.every(pc => typeof pc.BakedInputHash === 'string')).toBe(true);
}
function twoFamilies(a: string, b: string) {
  return nativeByteGlb(a, { patch: json => {
    json.nodes.push({ name: 'SecondFamily', extras: { realvirtual: { NodeId: 'second-family', ParametricComponent: nativeByteDefinition(b) } } });
    json.scenes[0].nodes.push(3);
  } });
}

type SavedState = 'matching' | 'stale code' | 'stale values' | 'missing hash' | 'missing geometry';
async function savedViewerBytes(text: string, state: SavedState): Promise<ArrayBuffer> {
  const root = await parseGlbSubtree(nativeByteGlb(text));
  let hash: string;
  try { hash = (await resolveFamilyInputs(root.getObjectByName('Family')!)).inputHash; }
  finally { disposeParametricTree(root); }
  return nativeByteGlb(text, { patch: json => {
    const pc = json.nodes[0].extras.realvirtual.ParametricComponent;
    if (state !== 'missing hash') pc.BakedInputHash = hash;
    if (state === 'stale code') pc.Code += ' /* changed since bake */';
    if (state === 'stale values') pc.Values.W = 200;
    if (state === 'missing geometry') json.nodes[0].children = [];
  } });
}
async function viewerOnly(text: string, state: SavedState) {
  await clearCadGlbCache();
  pureViewer = await createTestViewer('webgl', { desRunner: false });
  const viewer = pureViewer.viewer;
  vi.spyOn(viewer.features, 'ensureForComponentTypes').mockResolvedValue(undefined);
  const runner = vi.fn<NativeRuleRunner>().mockResolvedValue({ ok: false, code: 'unexpected-run', message: 'Viewer must not run code' });
  registerNativeRuleRunner(runner, 1);
  const bytes = await savedViewerBytes(text, state);
  // The production viewer bake, without authoring flags or an AssetDocument.
  await viewer.loadModel('native-viewer.glb', { data: bytes, selfContained: true });
  await viewer.whenSceneReady();
  expect(getActiveAssetContext()).toBeNull();
  expect(viewer.getPlugin('layout-planner')).toBeUndefined();
  if (state !== 'missing geometry') expect(viewer.lastLoadResult?.bakedAsset?.destructive).toBe(true);
  return { viewer, runner };
}
function hasVisibleMesh(w: { viewer: TestViewerHandle['viewer'] }): boolean {
  let visible = false;
  w.viewer.currentModelRoot!.traverseVisible(node => {
    if ((node as Mesh).isMesh && (node as Mesh).geometry.getAttribute('position')?.count) visible = true;
  });
  return visible;
}

describe('main-document consent applies only to its first load', () => {
  async function codeFreeOpening() {
    const w = await fixture(nativeByteGlb('no native definition', { patch: json => {
      delete json.nodes[0].extras.realvirtual.ParametricComponent;
    } }));
    expect(nativeGrants.inspectOpening(w.openId)).toMatchObject({ status: 'session', allowed: [], unanswered: [] });
    expect(codeFreeMainLoads.has(w.openId)).toBe(true);
    return w;
  }
  async function rememberPlacement(text: string) {
    const openId = allocateDocumentOpenId(), key = await nativeConsentKey('Three', text);
    try {
      await intakeNativeGlb(openId, nativeByteGlb(text));
      answerConsent(openId, 'always', [key]);
      expect(listGrants()).toContain(key);
    } finally { closeNativeOpening(openId); }
    return key;
  }
  async function reload(w: NonNullable<typeof world>, text: string) {
    await w.viewer.loadModel('native-projection.glb', { data: nativeByteGlb(text), preserveDocumentOpen: true,
      preserveHierarchy: true, preserveAuthoringHierarchy: true });
    await w.viewer.whenSceneReady();
    expect(w.viewer.documentOpenId).toBe(w.openId);
    return w.viewer.currentModelRoot!.getObjectByName('Family')!;
  }
  async function setCode(w: NonNullable<typeof world>, text: string) {
    ensureEditorCommandsRegistered();
    const family = w.viewer.currentModelRoot!.getObjectByName('Family')!;
    const path = w.viewer.registry!.getPathForNode(family)!;
    return commandRegistry.execute('editor.setField', { path, componentType: 'ParametricComponent',
      fieldName: 'Code', valueJson: JSON.stringify(text) }, { origin: 'mcp' });
  }

  it('a code-free main load grants editing before remembered placement code, which never promotes it to always', async () => {
    const text = code(), key = await rememberPlacement(text), w = await codeFreeOpening();
    const durable = listGrants(), first = code();
    // Permission already exists without the later remembered placement.
    await w.doc.applyOp({ ...assetOpHeader(), kind: 'addComponent', nodePath: w.path,
      componentType: 'ParametricComponent', fields: nativeByteDefinition('initial direct code') });
    expect(await commandRegistry.execute(w.command, { code: first }, { origin: 'mcp' })).toMatchObject({ ok: true });
    const family = await reload(w, text);
    expect(nativeGrants.inspectOpening(w.openId)).toMatchObject({ status: 'session', unanswered: [] });
    expect(nativeGrants.inspectOpening(w.openId).allowed).toContain(key);
    // The fixture command is eager and awaits the real document write. The
    // opening/admission rule must not depend on the first download of the
    // entire private editor command module under concurrent browser workers.
    // The following cases still cover editor.setField and its wire response.
    const next = code();
    expect(await commandRegistry.execute(w.command, { code: next }, { origin: 'mcp' }))
      .toMatchObject({ ok: true });
    await w.doc.whenIdle();
    expect(family.userData.realvirtual.ParametricComponent.Code).toBe(next);
    expect(w.codes).toEqual([first, next]);
    expect(nativeGrants.inspectOpening(w.openId)).toMatchObject({ status: 'session', requests: [] });
    expect(listGrants()).toEqual(durable);
    const openId = w.openId; w.dispose();
    expect(codeFreeMainLoads.has(openId)).toBe(false);
  });

  it('Always in a later byte dialog does not promote the editing status to always', async () => {
    const w = await codeFreeOpening(), text = code(), key = await nativeConsentKey('Three', text);
    await reload(w, text);
    expect(nativeGrants.inspectOpening(w.openId)).toMatchObject({ status: 'session', unanswered: [key] });
    mount(w); await dialog();
    await answerDialog('Always for this model');
    const regenerate = vi.mocked(regenerateNativeConsentFamilies);
    expect(regenerate).toHaveBeenCalledTimes(1);
    await act(async () => { await regenerate.mock.results[0].value; });
    await closedDialog();
    expect(nativeGrants.inspectOpening(w.openId)).toMatchObject({ status: 'session', unanswered: [], requests: [] });
    expect(listGrants()).toContain(key);
    const edited = code();
    expect(await setCode(w, edited)).toMatchObject({ ok: true });
    nativeGrants.onSaved(w.openId);
    expect(listGrants().sort()).toEqual([key, await nativeConsentKey('Three', edited)].sort());
  });

  it('a first main load containing remembered code still restores always for direct edits', async () => {
    const text = code(); await rememberPlacement(text);
    const w = await fixture(nativeByteGlb(text)), edited = code();
    expect(nativeGrants.inspectOpening(w.openId).status).toBe('always');
    expect(await setCode(w, edited)).toMatchObject({ ok: true });
    nativeGrants.onSaved(w.openId);
    expect(listGrants()).toContain(await nativeConsentKey('Three', edited));
  });

  it("a later unknown byte question and Don't run preserve clean editing without admitting its key", async () => {
    const w = await codeFreeOpening(), imported = code(), key = await nativeConsentKey('Three', imported);
    await w.doc.applyOp({ ...assetOpHeader(), kind: 'addComponent', nodePath: w.path,
      componentType: 'ParametricComponent', fields: nativeByteDefinition('initial direct code') });
    mount(w); const durable = listGrants();
    await act(async () => { await intakeNativeGlb(w.openId, nativeByteGlb(imported)); });
    await dialog();
    const during = code();
    await act(async () => { expect(await commandRegistry.execute(w.command, { code: during }, { origin: 'mcp' })).toMatchObject({ ok: true }); });
    expect(nativeGrants.isGranted(w.openId, key)).toBe(false);
    expect(w.codes).toEqual([during]);
    await answerDialog("Don't run"); await closedDialog();
    const after = code();
    expect(await commandRegistry.execute(w.command, { code: after }, { origin: 'mcp' })).toMatchObject({ ok: true });
    expect(w.codes).toEqual([during, after]);
    expect(nativeGrants.inspectOpening(w.openId)).toMatchObject({ status: 'session', denied: [key], unanswered: [] });
    expect(nativeGrants.isGranted(w.openId, key)).toBe(false);
    expect(listGrants()).toEqual(durable);
    // A direct writer cannot relabel the denied byte definition as its own.
    expect(await commandRegistry.execute(w.command, { code: imported }, { origin: 'mcp' }))
      .toMatchObject({ kind: 'consent-required', keys: [key] });
    expect(w.codes).toEqual([during, after]);
  });

  it('a document replacement ends clean editing and asks for the new unknown bytes', async () => {
    const w = await codeFreeOpening(), text = code(), oldId = w.openId;
    mount(w);
    await act(async () => { await w.viewer.loadModel('unknown-after-clean.glb', {
      data: nativeByteGlb(text), preserveHierarchy: true, preserveAuthoringHierarchy: true,
    }); });
    await dialog();
    expect(w.viewer.documentOpenId).not.toBe(oldId);
    expect(nativeGrants.inspectOpening(w.viewer.documentOpenId)).toMatchObject({ status: 'none', unanswered: [await nativeConsentKey('Three', text)] });
    expect(codeFreeMainLoads.has(oldId)).toBe(false);
    expect(w.codes).toEqual([]); expect(listGrants()).toEqual([]);
  });
});

describe('native consent in the pure viewer, with baked GLB bytes', () => {
  for (const answer of ['For this session', 'Always for this model'] as const) {
    it.each(['matching', 'stale code', 'stale values', 'missing hash', 'missing geometry'] as const)(
      `${answer}: %s saved geometry`, async state => {
        const w = await viewerOnly(code(), state);
        expect(hasVisibleMesh(w)).toBe(state !== 'missing geometry');
        expect(w.runner).not.toHaveBeenCalled();
        expect(w.viewer.simulationPauseReasons).toContain('native-consent');
        mount(w); await dialog();
        expect(screen.getByText(/ contains native code in 1 family from the loaded file\./)).toBeTruthy();
        expect(screen.queryByRole('heading', { name: 'Requested by a command' })).toBeNull();
        await answerDialog(answer);
        // Await the actual post-dialog action, including its async hash work.
        // No delay or early negative assertion can hide a late Problems entry.
        const regenerate = vi.mocked(regenerateNativeConsentFamilies);
        expect(regenerate).toHaveBeenCalledTimes(1);
        await act(async () => { await regenerate.mock.results[0].value; });
        expect(nativeGrants.inspectOpening(w.viewer.documentOpenId)).toMatchObject({ unanswered: [], requests: [] });
        // Regeneration can finish before MUI removes the closing modal.
        // Observe removal as well as the completed action, without a delay.
        await closedDialog();
        await vi.waitFor(() => expect(w.viewer.simulationPauseReasons).not.toContain('native-consent'));
        const editorHints = getProblems().filter(p => p.detail?.includes('Open this model in the editor'));
        expect(editorHints).toHaveLength(state === 'matching' ? 0 : 1);
        for (const hint of editorHints) expect(hint).toMatchObject({ code: 'parametric-generation-failed',
          detail: `${NATIVE_VIEWER_REGENERATE_MESSAGE}. ${PARAMETRIC_SAVED_GEOMETRY_MESSAGE}` });
        expect(getProblems().filter(p => p.code === 'consent-required')).toEqual([]);
        expect(hasVisibleMesh(w)).toBe(state !== 'missing geometry');
        expect(w.runner).not.toHaveBeenCalled();
      });
  }

  it("Don't run keeps saved geometry visible and reports consent-required", async () => {
    const w = await viewerOnly(code(), 'matching');
    expect(w.viewer.simulationPauseReasons).toContain('native-consent');
    mount(w); await dialog();
    await answerDialog("Don't run");
    expect(w.viewer.simulationPauseReasons).not.toContain('native-consent');
    await closedDialog();
    expect(hasVisibleMesh(w)).toBe(true);
    expect(getProblems().filter(p => p.code === 'consent-required')).toHaveLength(1);
    expect(getProblems().filter(p => p.code === 'consent-required')).toMatchObject([{ detail: NATIVE_LOAD_CONSENT_MESSAGE }]);
    expect(regenerateNativeConsentFamilies).not.toHaveBeenCalled();
    expect(w.runner).not.toHaveBeenCalled();
  });
});

describe('native consent holds only simulation, through the answer regeneration', () => {
  it('keeps the hold through an asynchronous regeneration while readiness is already settled', async () => {
    const w = await viewerOnly(code(), 'matching');
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(regenerateNativeConsentFamilies).mockImplementationOnce(async () => { await barrier; });
    try {
      mount(w); await dialog();
      await userEvent.click(screen.getByRole('button', { name: 'For this session' }));
      await vi.waitFor(() => expect(regenerateNativeConsentFamilies).toHaveBeenCalledTimes(1));
      await w.viewer.whenSceneReady();
      expect(w.viewer.simulationPauseReasons).toContain('native-consent');
      release();
      await vi.waitFor(() => expect(w.viewer.simulationPauseReasons).not.toContain('native-consent'));
    } finally { release(); }
  });

  it('model-cleared releases an unanswered old question without holding replacement readiness', async () => {
    const w = await viewerOnly(code(), 'matching');
    expect(w.viewer.simulationPauseReasons).toContain('native-consent');
    const plain = nativeByteGlb('code-free', { patch: json => { delete json.nodes[0].extras.realvirtual.ParametricComponent; } });
    await w.viewer.loadModel('replacement.glb', { data: plain });
    await w.viewer.whenSceneReady();
    expect(w.viewer.simulationPauseReasons).not.toContain('native-consent');
    expect(nativeGrants.inspectOpening(w.viewer.documentOpenId).unanswered).toEqual([]);
  });
});

describe('one native code question per model opening, from actual GLB bytes', () => {
  it.each(["Don't run", 'For this session', 'Always for this model'] as const)('%s answers all known families in one dialog', async answer => {
    const a = code(), b = code(), bytes = twoFamilies(a, b), w = await fixture(bytes);
    mount(w);
    await dialog();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByText(/^Native edit contains native code in 2 families from the loaded file\./)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'From the loaded file' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Requested by a command' })).toBeNull();
    expect(w.codes).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Show code' }));
    expect(screen.getByLabelText('Code for Family').textContent).toBe(a);
    expect(screen.getByLabelText('Code for SecondFamily').textContent).toBe(b);
    expect(screen.getByText((await nativeConsentKey('Three', a)).slice(0, 12))).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    await answerDialog(answer);
    expect(nativeGrants.inspectOpening(w.openId)).toMatchObject({ unanswered: [], requests: [] });
    await closedDialog();
    if (answer === "Don't run") {
      expect(w.codes).toEqual([]);
      expect(w.family.getObjectByName('SavedMesh')).toBeTruthy();
      for (let i = 0; i < 2; i++) await expect(w.build()).rejects.toMatchObject({ code: 'consent-required' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(getProblems().filter(p => p.code === 'consent-required')).toHaveLength(1);
      // Same unknown bytes again in this opening must not re-prompt.
      await act(async () => { await intakeNativeGlb(w.openId, bytes); });
      expect(screen.queryByRole('dialog')).toBeNull();
      cleanup(); mount(w, true);
      await userEvent.click(screen.getByRole('button', { name: 'Review native code…' }));
      await dialog();
      await answerDialog("Don't run");
    } else {
      await settled(w, 2);
      expect([...w.codes].sort()).toEqual([a, b].sort());
      expect(w.family.getObjectByName('Plate')).toBeTruthy();
    }
    const durable = answer === 'Always for this model';
    expect(listGrants()).toHaveLength(durable ? 2 : 0);
    cleanup(); w.dispose(); world = undefined;
    const reopened = await fixture(bytes);
    mount(reopened);
    if (durable) {
      expect(nativeGrants.inspectOpening(reopened.openId).unanswered).toEqual([]);
      expect(screen.queryByRole('dialog')).toBeNull();
    } else await dialog();
    expect(reopened.codes).toEqual([]);
  });

  it('later unknown byte intake asks once more in an approved opening', async () => {
    const w = await fixture(nativeByteGlb(code())); mount(w);
    await dialog(); await answerDialog('For this session');
    await settled(w, 1);
    await closedDialog();
    const imported = code(), key = await nativeConsentKey('Three', imported);
    await act(async () => { await intakeNativeGlb(w.openId, nativeByteGlb(imported)); });
    await dialog();
    expect(nativeGrants.isGranted(w.openId, key)).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Show code' }));
    expect(screen.getByLabelText('Code for Family').textContent).toBe(imported);
    await answerDialog("Don't run");
    expect(w.codes).toHaveLength(1);
  });

  it('shows both node names when two families share one hash', async () => {
    const text = code(), w = await fixture(twoFamilies(text, text)); mount(w); await dialog();
    expect(nativeGrants.inspectOpening(w.openId).unanswered).toHaveLength(1);
    expect(screen.getByText(/^Native edit contains native code in 2 families from the loaded file\./)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Show code' }));
    expect(screen.getByLabelText('Code for Family').textContent).toBe(text);
    expect(screen.getByLabelText('Code for SecondFamily').textContent).toBe(text);
  });

  it('a command request expands the open byte dialog, labels both groups and never resumes the command', async () => {
    const old = code(), next = code(), w = await fixture(nativeByteGlb(old));
    mount(w); await dialog();
    expect(screen.getByRole('button', { name: 'Show code' }).getAttribute('aria-expanded')).toBe('false');
    const before = w.doc.document.captureHistory();
    let result: unknown;
    await act(async () => { result = await commandRegistry.execute(w.command, { code: next }, { viewer: w.viewer, origin: 'mcp' }); });
    const nextKey = await nativeConsentKey('Three', next), oldKey = await nativeConsentKey('Three', old);
    expect(result).toMatchObject({ ok: false, kind: 'consent-required', keys: [nextKey], openId: w.openId });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByText(/1 family from the loaded file and 1 family requested by a command/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Requested by a command' })).toBeTruthy();
    expect(screen.getByText(/submitted by a command \(AI agent, macro or tool\)/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show code' }).getAttribute('aria-expanded')).toBe('true');
    expect(within(screen.getByRole('region', { name: 'From the loaded file' })).getByLabelText('Code for Family').textContent).toBe(old);
    expect(within(screen.getByRole('region', { name: 'Requested by a command' })).getByLabelText('Code for Family').textContent).toBe(next);
    expect(w.codes).toEqual([]); expect(w.doc.document.captureHistory()).toEqual(before);
    await answerDialog('Always for this model');
    await settled(w, 1);
    expect(w.codes).toEqual([old]);
    expect(w.family.userData.realvirtual.ParametricComponent.Code).toBe(old);
    expect(listGrants().sort()).toEqual([oldKey, nextKey].sort());
    expect(regenerateNativeConsentFamilies).toHaveBeenCalledWith(w.viewer, w.openId, [oldKey]);
  });

  it('a command request opens the dialog and ends permanently before its edit', async () => {
    const old = code(), next = code(), w = await fixture(nativeByteGlb(old));
    // Refuse the initial byte question so the next question is command-only.
    mount(w); await dialog(); await answerDialog("Don't run");
    await closedDialog();
    const before = w.doc.document.captureHistory();
    let result: unknown;
    await act(async () => { result = await commandRegistry.execute(w.command, { code: next }, { viewer: w.viewer, origin: 'mcp' }); });
    expect(result).toMatchObject({ ok: false, kind: 'consent-required', keys: [await nativeConsentKey('Three', next)], openId: w.openId });
    await dialog();
    expect(screen.queryByRole('heading', { name: 'From the loaded file' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Requested by a command' })).toBeTruthy();
    expect(screen.getByText(/^Native edit: 1 family requested by a command contains native code\./)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show code' }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByLabelText('Code for Family').textContent).toBe(next);
    await answerDialog('For this session');
    await closedDialog();
    expect(w.codes).toEqual([]); expect(w.doc.document.captureHistory()).toEqual(before);
    expect(w.family.userData.realvirtual.ParametricComponent.Code).toBe(old);
    expect(await commandRegistry.execute(w.command, { code: next }, { viewer: w.viewer, origin: 'mcp' })).toMatchObject({ ok: true });
    expect(w.codes).toEqual([next]);
  });

  it('another command re-expands code after the user collapsed the pending command question', async () => {
    const old = code(), first = code(), second = code(), w = await fixture(nativeByteGlb(old));
    mount(w); await dialog();
    await act(async () => { await commandRegistry.execute(w.command, { code: first }, { viewer: w.viewer, origin: 'mcp' }); });
    expect(screen.getByRole('button', { name: 'Show code' }).getAttribute('aria-expanded')).toBe('true');
    await userEvent.click(screen.getByRole('button', { name: 'Show code' }));
    expect(screen.getByRole('button', { name: 'Show code' }).getAttribute('aria-expanded')).toBe('false');
    await act(async () => { await commandRegistry.execute(w.command, { code: second }, { viewer: w.viewer, origin: 'mcp' }); });
    expect(screen.getByRole('button', { name: 'Show code' }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/1 family from the loaded file and 2 families requested by a command/)).toBeTruthy();
    const requested = within(screen.getByRole('region', { name: 'Requested by a command' }));
    expect(requested.getAllByLabelText('Code for Family').map(node => node.textContent).sort()).toEqual([first, second].sort());
    expect(w.codes).toEqual([]); expect(listGrants()).toEqual([]);
  });

  it('lists and revokes durable approvals, preserving the current opening until the next load', async () => {
    const bytes = nativeByteGlb(code()), w = await fixture(bytes); mount(w, true);
    await dialog(); await answerDialog('Always for this model');
    await settled(w, 1);
    expect(nativeGrants.inspectOpening(w.openId)).toMatchObject({ unanswered: [], requests: [] });
    // The closing modal keeps background content aria-hidden until it exits.
    await closedDialog();
    expect(screen.getByRole('table', { name: 'Native code approvals' })).toBeTruthy();
    expect(screen.getByText('Native edit')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Revoke Native edit' }));
    expect(listGrants()).toEqual([]);
    await w.build(); expect(w.codes).toHaveLength(2);
    cleanup(); w.dispose(); world = undefined;
    const reopened = await fixture(bytes); mount(reopened, true); await dialog();
    await answerDialog('Always for this model'); await settled(reopened, 1);
    await closedDialog();
    await userEvent.click(screen.getByRole('button', { name: 'Revoke all' }));
    expect(listGrants()).toEqual([]);
    expect(screen.getByText(/already open session stay unchanged/)).toBeTruthy();
  });

  it.each(['local', 'hosted', 'CONNECT'] as const)('shows the project/PLC warning only for %s deployment detection', async deployment => {
    if (deployment === 'hosted') setAppConfig({ hostedDeploy: true });
    if (deployment === 'CONNECT') document.cookie = `${ORIGIN_MARKER_COOKIE}=1; Path=/`;
    const w = await fixture(nativeByteGlb(code())); mount(w); await dialog();
    expect(!!screen.queryByText('This code can access project data and PLC signals in this session.')).toBe(deployment !== 'local');
  });

  it('without an HMI, repeated attempts fail and report one problem', async () => {
    const w = await fixture(nativeByteGlb(code()));
    for (let i = 0; i < 2; i++) await expect(w.build()).rejects.toMatchObject({ code: 'consent-required' });
    expect(w.codes).toEqual([]); expect(listGrants()).toEqual([]);
    expect(getProblems().filter(p => p.code === 'consent-required')).toHaveLength(1);
  });

  it('host loss discards questions; an explicit review can ask again without granting', async () => {
    const w = await fixture(nativeByteGlb(code())), view = mount(w); await dialog();
    view.unmount();
    expect(nativeGrants.inspectOpening(w.openId).requests).toEqual([]);
    expect(nativeGrants.inspectOpening(w.openId).allowed).toEqual([]);
    mount(w, true); expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Review native code…' })); await dialog();
    expect(w.codes).toEqual([]);
  });

  it('a refused socket and intentional bridge disconnect leave the tab question and dialog intact', async () => {
    const w = await fixture(nativeByteGlb(code()));
    await expect(w.build()).rejects.toMatchObject({ code: 'consent-required' });
    mount(w); const question = await dialog(), before = nativeGrants.inspectOpening(w.openId);
    const ws = installFakeWebSocket(), plugin = new McpBridgePlugin();
    const internals = plugin as unknown as { _pageContext(): unknown; _isPageVisible(): boolean; _diagnose(): void; onDestroy(): void };
    vi.spyOn(internals, '_pageContext').mockReturnValue({ protocol: 'http:', host: 'localhost:5100',
      origin: 'http://localhost:5100', isDevServer: false, markerCookie: true, isLoopbackPage: true });
    vi.spyOn(internals, '_isPageVisible').mockReturnValue(true);
    vi.spyOn(internals, '_diagnose').mockImplementation(() => {});
    localStorage.setItem('rv-ai-bridge', JSON.stringify({ enabled: true, port: '5100' }));
    try {
      plugin.init(w.viewer);
      await act(async () => { ws.last.refuse(); });
      expect(nativeGrants.inspectOpening(w.openId)).toEqual(before);
      expect(screen.getByRole('dialog', { name: 'Run component code?' })).toBe(question);
      await act(async () => { plugin.onDeactivate(); });
      expect(nativeGrants.inspectOpening(w.openId)).toEqual(before);
      expect(screen.getByRole('dialog', { name: 'Run component code?' })).toBe(question);
      expect(w.codes).toEqual([]); expect(listGrants()).toEqual([]);
    } finally { internals.onDestroy(); ws.restore(); localStorage.removeItem('rv-ai-bridge'); }
  });

  it('a real document replacement drops the old question and asks for the new opening', async () => {
    const first = code(), second = code(), w = await fixture(nativeByteGlb(first)); mount(w); await dialog();
    const oldId = w.openId;
    await act(async () => { await w.viewer.loadModel('next-native.glb', {
      data: nativeByteGlb(second), preserveHierarchy: true, preserveAuthoringHierarchy: true,
    }); });
    await dialog();
    expect(w.viewer.documentOpenId).not.toBe(oldId);
    expect(nativeGrants.inspectOpening(oldId)).toMatchObject({ requests: [], definitions: [], allowed: [] });
    await userEvent.click(screen.getByRole('button', { name: 'Show code' }));
    expect(screen.getByLabelText('Code for Family').textContent).toBe(second);
    await answerDialog("Don't run");
    expect(w.codes).toEqual([]); expect(listGrants()).toEqual([]);
  });
});
