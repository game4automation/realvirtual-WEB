// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeEditFixture } from './helpers/native-edit-fixture';
import { nativeByteDefinition, nativeByteGlb } from './helpers/native-byte-glb';
import { nativeConsentKey } from '../src/core/engine/rv-native-consent-key';
import { nativeGrants, answerConsent, NATIVE_GRANTS_STORAGE_KEY } from '../src/core/project/rv-native-grants';
import { NATIVE_EDIT_CONSENT_MESSAGE, NATIVE_LOAD_CONSENT_MESSAGE } from '../src/core/project/rv-native-consent-protocol';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { buildCallContext, dispatchBoundCommand, commandResultJson } from '../src/core/hmi/rv-command-context';
import { CommandRegistry, commandRegistry } from '../src/core/hmi/rv-command-registry';
import { getProblems, clearAllProblems } from '../src/core/hmi/problems-store';
import { makeDraftScene } from '../src/core/hmi/scene/rv-scene-types';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { regenerateParametric } from '../src/core/editor/rv-parametric-regenerate';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { inlinePickPort } from './fixtures/bake-fixture';
import { parametricPlacementGate } from '../src/core/engine/rv-parametric-consent';
import { parametricRequestRefusal } from '../src/plugins/layout-planner/planner-parametric-request';
import { classifyCommandOutcome } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import './helpers/native-cache-preload';

await import('../src/core/project/rv-native-headless-result');

let world: Awaited<ReturnType<typeof nativeEditFixture>> | undefined, serial = 0;
const code = () => `function generate() { /* protocol-${++serial} */ }`;
beforeEach(() => { localStorage.removeItem(NATIVE_GRANTS_STORAGE_KEY); clearAllProblems(); });
afterEach(() => { world?.dispose(); world = undefined; vi.restoreAllMocks(); clearAllProblems(); });

describe('native consent is an ordinary structured command failure', () => {
  it.each(['consent-required', 'timeout', 'aborted'] as const)('%s keeps request identity in classification, execute and batch results', async kind => {
    const w = world = await nativeEditFixture(nativeByteGlb(code()));
    const refusal = parametricRequestRefusal('Request refused', w.openId, ['test-key'], kind);
    const identity = { requestId: (refusal as Error & { requestId: string }).requestId, keys: ['test-key'], openId: w.openId };
    expect(classifyCommandOutcome({ ok: false, kind, reason: refusal.message, ...identity }, null))
      .toMatchObject({ status: 'failed', kind, ...identity });
    const impl = { enabled: () => true as const, run: () => { throw refusal; } };
    const off = commandRegistry.register({ id: 'native.test.refusal', label: 'Refuse', scope: 'none', available: true,
      unavailableReason: 'Unavailable', readOnly: false, argsSchema: {}, eagerImpl: impl, impl: async () => impl });
    try {
      const tools = new McpCommandTools(() => w.viewer);
      expect(JSON.parse(await tools.webExecute('native.test.refusal', '{}')))
        .toMatchObject({ ok: false, kind, ...identity });
      expect(JSON.parse(await tools.webBatch(JSON.stringify([{ command: 'native.test.refusal' }]))))
        .toMatchObject({ ok: false, steps: [{ status: 'failed', errorKind: kind, ...identity }] });
    } finally { off(); }
  });

  it.each(['registry', 'execute', 'batch', 'bound'] as const)('%s refuses without ops or history, and only an explicit retry runs once', async route => {
    const old = code(), next = code(), w = world = await nativeEditFixture(nativeByteGlb(old));
    expect(getProblems().filter(p => p.code === 'consent-required')).toMatchObject([{ detail: NATIVE_LOAD_CONSENT_MESSAGE }]);
    const key = await nativeConsentKey('Three', next), before = w.doc.document.captureHistory(), seq = w.doc.document.changeSeq;
    const tools = new McpCommandTools(() => w.viewer);
    const invoke = async () => {
      if (route === 'registry') return commandRegistry.execute(w.command, { code: next }, { viewer: w.viewer, origin: 'ui' });
      if (route === 'bound') return JSON.parse(commandResultJson(await dispatchBoundCommand(buildCallContext(w.command, { code: next }, w.viewer), w.viewer)));
      if (route === 'batch') return JSON.parse(await tools.webBatch(JSON.stringify([{ command: w.command, args: { code: next } }]))).steps[0];
      return JSON.parse(await tools.webExecute(w.command, JSON.stringify({ code: next })));
    };
    const refused = await invoke();
    expect(refused).toMatchObject({ [route === 'batch' ? 'errorKind' : 'kind']: 'consent-required',
      requestId: expect.any(String), keys: [key], openId: w.openId });
    expect(refused.reason ?? refused.error).toBe(NATIVE_EDIT_CONSENT_MESSAGE);
    expect(getProblems().filter(p => p.code === 'consent-required')).toMatchObject([{ detail: NATIVE_EDIT_CONSENT_MESSAGE }]);
    expect(w.codes).toEqual([]); expect(w.family.userData.realvirtual.ParametricComponent.Code).toBe(old);
    expect(w.doc.document.captureHistory()).toEqual(before); expect(w.doc.document.changeSeq).toBe(seq);
    expect(nativeGrants.inspectOpening(w.openId).requests).toContainEqual(expect.objectContaining({ requestId: refused.requestId }));
    answerConsent(w.openId, 'session', [key]);
    await Promise.resolve(); expect(w.codes).toEqual([]); expect(w.doc.document.changeSeq).toBe(seq);
    await invoke(); expect(w.codes).toEqual([next]); expect(w.doc.document.opCount).toBe(before.ops.length + 1);
  });

  it('batch stops on consent even with stopOnError=false; retrying from stoppedAtStep never repeats its successful prefix', async () => {
    const w = world = await nativeEditFixture(nativeByteGlb(code())), next = code(); let prefix = 0;
    const impl = { enabled: () => true as const, run: () => { prefix++; return {}; } };
    const off = commandRegistry.register({ id: 'native.test.prefix', label: 'Prefix', scope: 'none', available: true,
      unavailableReason: 'Unavailable', readOnly: false, argsSchema: {}, eagerImpl: impl, impl: async () => impl });
    try {
      const tools = new McpCommandTools(() => w.viewer), steps = [
        { command: 'native.test.prefix' }, { command: w.command, args: { code: next } }, { command: 'native.test.prefix' },
      ];
      const result = JSON.parse(await tools.webBatch(JSON.stringify(steps), false));
      expect(result).toMatchObject({ ok: false, ran: 2, stopped: { step: 2 }, stoppedAtStep: 1, completedSteps: 1, steps: [
        { step: 1 }, { step: 2, errorKind: 'consent-required', requestId: expect.any(String), openId: w.openId },
      ] });
      expect(result.error).toContain('After consent, resubmit only from step 1 (0-based)');
      expect(prefix).toBe(1); expect(w.codes).toEqual([]);
      answerConsent(w.openId, 'session', [await nativeConsentKey('Three', next)]);
      expect(prefix).toBe(1); expect(w.codes).toEqual([]);
      expect(JSON.parse(await tools.webBatch(JSON.stringify(steps.slice(result.stoppedAtStep)), false))).toMatchObject({ ok: true, ran: 2 });
      expect(prefix).toBe(2); expect(w.codes).toEqual([next]);
    } finally { off(); }
  });

  it('no host returns the same kind and supplied key plus exactly one Problems entry', async () => {
    setActiveAssetContext(null);
    const registry = new CommandRegistry(), run = vi.fn(), text = code();
    const impl = { enabled: () => true as const, run };
    registry.register({ id: 'editor.parametricDraft', label: 'Draft', scope: 'none', available: true, unavailableReason: 'Unavailable',
      readOnly: false, argsSchema: {}, eagerImpl: impl, impl: async () => impl });
    const args = { address: '#missing', definition: nativeByteDefinition(text) };
    for (let i = 0; i < 2; i++) expect(await registry.execute('editor.parametricDraft', args, { origin: 'mcp' }))
      .toMatchObject({ ok: false, kind: 'consent-required', requestId: expect.any(String),
        keys: [await nativeConsentKey('Three', text)], openId: null, reason: NATIVE_EDIT_CONSENT_MESSAGE });
    expect(run).not.toHaveBeenCalled(); expect(getProblems().filter(p => p.code === 'consent-required')).toHaveLength(1);
  });

  it('document change and host detachment discard pending requests without granting anything', async () => {
    const w = world = await nativeEditFixture(nativeByteGlb(code())), next = code();
    await commandRegistry.execute(w.command, { code: next }, { viewer: w.viewer, origin: 'shortcut' });
    expect(nativeGrants.inspectOpening(w.openId).requests).toHaveLength(1);
    commandRegistry.attachViewer(undefined);
    expect(nativeGrants.inspectOpening(w.openId).requests).toEqual([]); expect(w.codes).toEqual([]);
    await commandRegistry.execute(w.command, { code: next }, { viewer: w.viewer, origin: 'ui' });
    await w.viewer.loadScene(makeDraftScene({ kind: 'empty' }, 'Second document'));
    expect(w.viewer.documentOpenId).not.toBe(w.openId);
    expect(nativeGrants.inspectOpening(w.openId)).toMatchObject({ requests: [], allowed: [] });
    expect(w.codes).toEqual([]);
  });

  it('regeneration preserves the request fields and never writes when consent is missing', async () => {
    const text = code(), w = world = await nativeEditFixture(nativeByteGlb(text)), before = w.doc.document.changeSeq;
    const out = await regenerateParametric({ viewer: w.viewer, doc: w.doc }, w.path, { W: 120 }, { force: true });
    expect(out).toMatchObject({ status: 'failed', kind: 'consent-required', requestId: expect.any(String),
      keys: [await nativeConsentKey('Three', text)], openId: w.openId, error: { code: 'consent-required' } });
    expect(w.codes).toEqual([]); expect(w.doc.document.changeSeq).toBe(before);
  });

  it('placement fallback keeps saved geometry, while an editing consumer receives the original structured failure', async () => {
    const w = world = await nativeEditFixture(nativeByteGlb(code())), assetCode = code();
    const url = URL.createObjectURL(new Blob([nativeByteGlb(assetCode)]));
    const cache = new ModelCache(new GLTFLoader(), { pickPort: inlinePickPort, documentOpenId: () => w.openId,
      canRunParametricGenerator: parametricPlacementGate(w.viewer) });
    const parametric = [{ familyNodeId: 'byte-family', values: { W: 145 } }];
    try {
      const display = await cache.getOrLoadBaked(url, undefined, { parametric });
      expect(display.template.getObjectByName('Family')).toBeTruthy(); expect(w.codes).toEqual([]);
      await expect(cache.getOrLoadBaked(url, undefined, { parametric, requireParametricSuccess: true }))
        .rejects.toMatchObject({ code: 'consent-required', requestId: expect.any(String),
          keys: [await nativeConsentKey('Three', assetCode)], openId: w.openId });
      expect(w.codes).toEqual([]);
    } finally { cache.dispose(); URL.revokeObjectURL(url); }
  });
});
