// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
import feedthroughUrl from './fixtures/Feedthrough.fmu?url';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureFmuAttachCommandRegistered } from '../src/core/hmi/fmu-attach-command-descriptors';
import { runAttachFmu } from '../src/core/hmi/FmuAttachAction';
import { getProjectStore } from '../src/core/project/project-store';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { getFmuInstances } from '../src/core/engine/rv-fmu';
import { binaryResources, readGlbJson, extractGlbBufferViews } from '../src/core/engine/rv-binary-resources';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { fmuProjectBackend } from './helpers/fmu-project-backend';

function world() {
  const scene = new Scene(), model = new Group(), node = new Object3D();
  model.name = 'Asset'; node.name = 'A'; model.add(node); scene.add(model);
  const registry = new NodeRegistry();
  model.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const viewer = { scene, registry, currentModelRoot: model, documentOpenId: 1,
    modes: { activeMode: 'editor' }, signalStore: new SignalStore(), transportManager: {},
    getPlugin() {}, markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on() { return () => {}; }, rebuildGroupedBvh() {},
  } as unknown as RVViewer;
  const doc = scratchAssetDocument(viewer);
  return { viewer, doc, node, model, path: NodeRegistry.computeNodePath(node) };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function syntheticFmu(options: { win64?: boolean; fmi?: string; coSimulation?: boolean } = {}) {
  const entries = unzipSync(new Uint8Array(await (await fetch(feedthroughUrl)).arrayBuffer()));
  let xml = strFromU8(entries['modelDescription.xml']);
  if (options.fmi) xml = xml.replace('fmiVersion="2.0"', `fmiVersion="${options.fmi}"`);
  if (options.coSimulation === false) xml = xml.replaceAll('CoSimulation', 'ModelExchange');
  entries['modelDescription.xml'] = strToU8(xml);
  if (options.win64 === false) for (const key of Object.keys(entries)) if (key.startsWith('binaries/win64/')) delete entries[key];
  return new File([zipSync(entries)], 'Synthetic.fmu');
}
let env: ReturnType<typeof world>;
let project: ReturnType<typeof fmuProjectBackend>;
const extraDocs: ReturnType<typeof scratchAssetDocument>[] = [];
beforeEach(() => {
  binaryResources._resetForTesting(); resetProblemsForTests();
  env = world(); project = fmuProjectBackend();
  vi.spyOn(getProjectStore(), 'getBackend').mockImplementation(() => project.backend);
  setActiveAssetContext({ viewer: env.viewer, doc: env.doc });
  ensureFmuAttachCommandRegistered();
});
afterEach(() => {
  setActiveAssetContext(null); env.doc.dispose(); extraDocs.splice(0).forEach(doc => doc.dispose());
  for (const fmu of [...getFmuInstances()]) fmu.dispose();
  vi.restoreAllMocks();
});
function switchDocument() {
  const doc = scratchAssetDocument(env.viewer); extraDocs.push(doc);
  // Deliberately keep viewer, root, node and path identical: the document handle must reject this.
  setActiveAssetContext({ viewer: env.viewer, doc });
  return doc;
}

describe('fmu.attach project-backed UI and replay', () => {
  it('copies to a free name with create-CAS, dispatches once, replays the project bytes, and saves embedded bytes', async () => {
    project.files.set('fmu/Synthetic.fmu', new Uint8Array([0]));
    const file = await syntheticFmu();
    const execute = vi.spyOn(commandRegistry, 'execute');
    expect(await runAttachFmu(env.path, file)).toBe(true);
    expect(project.writeDocument).toHaveBeenCalledOnce();
    expect(project.writeDocument).toHaveBeenCalledWith('fmu/Synthetic_2.fmu', expect.any(Uint8Array), { expectedRevision: 'create' });
    expect(execute).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledWith('fmu.attach', { path: env.path, relPath: 'fmu/Synthetic_2.fmu' }, expect.objectContaining({ origin: 'ui' }));
    const embed = env.node.userData.realvirtual.Fmu.FmuEmbed;
    const saved = await exportAssetGlb(env.model, 'Synthetic');
    const json = readGlbJson(saved)!;
    const savedNode = (json.nodes as Array<{ extras?: { realvirtual?: { Fmu?: { FmuEmbed: { bufferView: number } } } } }>).find(n => n.extras?.realvirtual?.Fmu)!;
    const view = savedNode.extras!.realvirtual!.Fmu!.FmuEmbed.bufferView;
    expect(view).toBeGreaterThanOrEqual(0);
    expect(extractGlbBufferViews(saved, [{ bufferView: view, byteLength: embed.byteLength, sha256: embed.sha256 }])[0].bytes).toEqual(project.files.get('fmu/Synthetic_2.fmu'));
    const result = await commandRegistry.execute('fmu.attach', { path: env.path, relPath: 'fmu/Synthetic_2.fmu' }, { origin: 'mcp', viewer: env.viewer });
    expect(result.ok).toBe(true);
    expect(env.node.userData.realvirtual.Fmu.FmuEmbed.sha256).toBe(embed.sha256);
  });

  it.each([{ fmi: '1.0' }, { coSimulation: false }, { win64: false }])('refuses unsupported packages before any op: %j', async options => {
    const file = await syntheticFmu(options);
    project.files.set('fmu/rejected.fmu', new Uint8Array(await file.arrayBuffer()));
    const apply = vi.spyOn(env.doc, 'applyOp');
    const revision = env.doc.revision;
    const result = await commandRegistry.execute('fmu.attach', { path: env.path, relPath: 'fmu/rejected.fmu' }, { origin: 'mcp', viewer: env.viewer });
    expect(result.ok).toBe(false); expect(apply).not.toHaveBeenCalled();
    expect(env.doc.revision).toBe(revision); expect(env.doc.getSnapshot().canUndo).toBe(false);
  });

  it.each(['../outside.fmu', '/outside.fmu', 'C:/outside.fmu', 'fmu/not-a-package.txt'])('refuses non-project paths before reading: %s', async relPath => {
    const apply = vi.spyOn(env.doc, 'applyOp');
    const result = await commandRegistry.execute('fmu.attach', { path: env.path, relPath }, { origin: 'mcp', viewer: env.viewer });
    expect(result).toMatchObject({ ok: false, kind: 'invalid-args' });
    expect(project.readDocument).not.toHaveBeenCalled(); expect(apply).not.toHaveBeenCalled();
  });

  it('refuses a read-only project before invoking a picker or copying', async () => {
    project = fmuProjectBackend(false);
    const create = vi.spyOn(document, 'createElement');
    expect(await runAttachFmu(env.path)).toBe(false);
    expect(create.mock.calls.some(([tag]) => tag === 'input')).toBe(false);
    expect(project.writeDocument).not.toHaveBeenCalled();
    expect(getProblems().some(p => p.detail?.includes('read-only'))).toBe(true);
  });

  it.each(['document', 'backend'])('switching %s while the picker is open copies and writes nothing', async kind => {
    const file = await syntheticFmu();
    const realCreate = document.createElement.bind(document);
    let input: HTMLInputElement | undefined;
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, opts?: ElementCreationOptions) => {
      const element = realCreate(tag, opts);
      if (tag === 'input') { input = element as HTMLInputElement; input.click = () => {}; }
      return element;
    }) as typeof document.createElement);
    const pending = runAttachFmu(env.path);
    await vi.waitFor(() => expect(input).toBeDefined());
    const original = project;
    const next = kind === 'document' ? switchDocument() : null;
    if (kind === 'backend') project = fmuProjectBackend();
    Object.defineProperty(input!, 'files', { value: [file] }); input!.dispatchEvent(new Event('change'));
    expect(await pending).toBe(false);
    expect(project.writeDocument).not.toHaveBeenCalled();
    expect(original.writeDocument).not.toHaveBeenCalled();
    expect(next?.revision ?? 0).toBe(0); expect(env.doc.revision).toBe(0);
  });

  it.each(['document', 'backend'])('a %s switch during copy keeps the copied file and attaches nothing', async kind => {
    const file = await syntheticFmu(), gate = deferred<void>();
    const original = project, write = project.writeDocument.getMockImplementation()!;
    project.writeDocument.mockImplementation(async (...args) => { const result = await write(...args); await gate.promise; return result; });
    const pending = runAttachFmu(env.path, file);
    await vi.waitFor(() => expect(original.writeDocument).toHaveBeenCalledOnce());
    const next = kind === 'document' ? switchDocument() : null;
    if (kind === 'backend') project = fmuProjectBackend();
    gate.resolve();
    expect(await pending).toBe(false);
    expect(original.files.has('fmu/Synthetic.fmu')).toBe(true);
    expect(env.doc.revision).toBe(0); expect(next?.revision ?? 0).toBe(0);
    expect(getProblems().some(p => p.detail?.includes('remains at'))).toBe(true);
  });

  it.each(['document', 'backend'])('a %s switch during command file reading runs no op in either document', async kind => {
    const file = await syntheticFmu();
    project.files.set('fmu/Synthetic.fmu', new Uint8Array(await file.arrayBuffer()));
    const gate = deferred<void>(), read = project.readDocument.getMockImplementation()!;
    project.readDocument.mockImplementation(async path => { const value = await read(path); await gate.promise; return value; });
    const pending = commandRegistry.execute('fmu.attach', { path: env.path, relPath: 'fmu/Synthetic.fmu' }, { origin: 'mcp', viewer: env.viewer });
    await vi.waitFor(() => expect(project.readDocument).toHaveBeenCalledOnce());
    const next = kind === 'document' ? switchDocument() : null;
    if (kind === 'backend') project = fmuProjectBackend();
    gate.resolve();
    expect(await pending).toMatchObject({ ok: false, kind: 'stale' });
    expect(env.doc.revision).toBe(0); expect(next?.revision ?? 0).toBe(0);
  });
});
