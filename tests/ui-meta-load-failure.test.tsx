// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Group, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { loadSchemaFromSpec, registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { componentSetFields } from '../src/core/hmi/component-commands';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { ComponentSection } from '../src/core/hmi/rv-component-section';

const state = vi.hoisted(() => ({
  loaded: false, error: undefined as unknown,
  listeners: new Set<() => void>(),
  ensure: vi.fn<(load: () => Promise<void>) => Promise<void>>(),
}));
// Exercise the loader API: a throwing module factory aborts browser runners with
// an unhandled mocking rejection instead of simulating a recoverable chunk failure.
vi.mock('../src/core/engine/rv-ui-meta', async importOriginal => {
  const original = await importOriginal<typeof import('../src/core/engine/rv-ui-meta')>();
  return { ...original,
    uiMetaLoaded: () => state.loaded,
    uiMetaLoadError: () => state.error,
    subscribeUiMeta: (listener: () => void) => {
      state.listeners.add(listener); return () => { state.listeners.delete(listener); };
    },
    ensureUiMeta: () => state.ensure(original.ensureUiMeta),
  };
});
afterEach(() => { cleanup(); setActiveEditTarget(null); });

it('keeps rule rows closed through loading and failure, leaves other rows and commands usable, and retries', async () => {
  localStorage.clear();
  let fail: (() => void) | undefined;
  state.ensure.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
    fail = () => {
      state.error = new Error('UI chunk unavailable');
      state.listeners.forEach(listener => listener());
      reject(state.error);
    };
  })).mockImplementationOnce(async load => {
    await load(); state.loaded = true; state.error = undefined;
    state.listeners.forEach(listener => listener());
  });
  const schema = loadSchemaFromSpec('BlockageBudget');
  registerComponentSchema('BlockageBudget', { ...schema,
    MaxWaitSec: { ...schema.MaxWaitSec, group: 'Budget' },
    MaxIdleSec: { ...schema.MaxIdleSec, group: 'Budget' },
  });
  const data = { MaxWaitSec: 60, MaxIdleSec: 120, WarmupSec: 30 };
  const node = new Group(); node.name = 'Part'; node.userData.realvirtual = { BlockageBudget: data };
  const registry = new NodeRegistry(); registry.registerNode('Part', node);
  const viewer = { registry, currentModelRoot: node, modes: { activeMode: 'hmi' },
    getPlugin: () => undefined, on: () => () => {}, signalStore: null } as unknown as RVViewer;
  const write = vi.fn();
  setActiveEditTarget({ available: true, persistsTo: 'variant',
    setField() {}, unsetField() {}, setFieldAsync: async (_path, _type, field, value) => { write(field, value); },
    withTransaction: async (_label, fn) => fn() });
  const commit = vi.fn();
  render(<ComponentSection nodePath="Part" componentType="BlockageBudget" data={data}
    overriddenFields={new Set()} consumedOnly viewer={viewer} signalStore={null}
    onFieldEdit={commit} onFieldReset={vi.fn()} onResetComponent={vi.fn()} />);
  await waitFor(() => expect(fail).toBeTypeOf('function'), { timeout: 15000 });
  expect(document.querySelector('[data-rules-ready]')).toBeNull();
  expect(state.ensure).toHaveBeenCalledTimes(1);
  const wait = screen.getByRole('textbox', { name: 'MaxWaitSec' });
  const enter = (input: HTMLElement, value: string) => {
    fireEvent.change(input, { target: { value } }); fireEvent.keyDown(input, { key: 'Enter' });
  };
  enter(wait, '100');
  expect(commit).not.toHaveBeenCalled();
  expect(screen.getAllByText('Loading field rules…').length).toBeGreaterThan(0);
  enter(screen.getByRole('textbox', { name: 'WarmupSec' }), '10');
  expect(commit).toHaveBeenLastCalledWith('WarmupSec', 10);
  commit.mockClear();
  await act(async () => { fail!(); });
  const retry = await screen.findByRole('button', { name: 'Retry field rules' });
  expect(document.querySelector('[data-rules-ready]')).toBeNull();
  expect(screen.getByText('Field rules could not be loaded. Fields with rules remain unavailable.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Budget' })).toBeNull();
  // ExpectedWaits uses the standard JSON textbox alongside the three numeric fields.
  expect(screen.getAllByRole('textbox')).toHaveLength(4);
  enter(wait, '110');
  expect(commit).not.toHaveBeenCalled();
  expect(screen.getAllByText('Field rules could not be loaded. Retry in the component section.').length).toBeGreaterThan(0);
  enter(screen.getByRole('textbox', { name: 'WarmupSec' }), '11');
  expect(commit).toHaveBeenLastCalledWith('WarmupSec', 11);

  // Use the same real editor document/overlay environment as hidden-field-write.
  await __clearDraftStoresForTests();
  const commandNode = new Group(); commandNode.name = 'Part';
  commandNode.userData.realvirtual = { BlockageBudget: { ...data } };
  const scene = new Scene(); scene.add(commandNode);
  const commandRegistry = new NodeRegistry(); commandRegistry.registerNode('Part', commandNode);
  const overlay = new RvExtrasEditorPlugin();
  const commandViewer = {
    scene, registry: commandRegistry, currentModelRoot: commandNode,
    signalStore: null, transportManager: null, modes: { activeMode: 'editor' },
    getPlugin: (id: string) => id === 'rv-extras-editor' ? overlay : undefined,
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }), selectPaths() {}, clear() {} },
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on: () => () => {},
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {},
  } as unknown as RVViewer;
  (overlay as unknown as { _viewer: RVViewer })._viewer = commandViewer;
  const doc = scratchAssetDocument(commandViewer);
  const inspectorTarget = getActiveEditTarget();
  setActiveAssetContext({ viewer: commandViewer, doc });
  setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: doc,
    setField() {}, unsetField() {}, withTransaction: async (_label, fn) => fn() });
  try {
    const ctx = { viewer: commandViewer, doc, selection: [], mode: 'editor', handle: null };
    const command = (props: Record<string, unknown>) => componentSetFields.run(ctx,
      { path: 'Part', type: 'BlockageBudget', props: JSON.stringify(props) });
    expect(await command({ MaxWaitSec: 0 })).toMatchObject({ applied: {}, rejected: [{ field: 'MaxWaitSec', reason: 'Must be greater than 0' }] });
    expect(commandNode.userData.realvirtual.BlockageBudget.MaxWaitSec).toBe(60);
    expect(write).not.toHaveBeenCalled();
    expect(await command({ WarmupSec: 12 })).toMatchObject({ applied: { WarmupSec: 12 }, rejected: [] });
    expect(commandNode.userData.realvirtual.BlockageBudget.WarmupSec).toBe(12);
    // Cross-field command enforcement remains plan-2411, even with the UI file unavailable.
    expect(await command({ MaxWaitSec: 200 })).toMatchObject({ applied: { MaxWaitSec: 200 }, rejected: [] });
    expect(commandNode.userData.realvirtual.BlockageBudget.MaxWaitSec).toBe(200);
    expect(state.ensure).toHaveBeenCalledTimes(1);
  } finally {
    setActiveAssetContext(null);
    setActiveEditTarget(inspectorTarget);
    doc.dispose();
  }

  commit.mockClear();
  fireEvent.click(retry);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry field rules' })).toBeNull());
  await waitFor(() => expect(document.querySelector('[data-rules-ready]')).not.toBeNull());
  expect(screen.queryByText('Loading field rules…')).toBeNull();
  expect(screen.queryByText('Field rules could not be loaded. Retry in the component section.')).toBeNull();
  expect(state.ensure).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Budget' })).toBeTruthy();
  // The same input and its dirty draft survive failure, retry and group hydration.
  expect(screen.getByRole('textbox', { name: 'MaxWaitSec' })).toBe(wait);
  expect(wait).toHaveProperty('value', '110');
  expect(commit).not.toHaveBeenCalled();
  fireEvent.keyDown(wait, { key: 'Enter' });
  expect(commit).toHaveBeenLastCalledWith('MaxWaitSec', 110);
  commit.mockClear();
  enter(wait, '200');
  expect(commit).not.toHaveBeenCalled();
  // Other alerts (e.g. the JSON editor) may be present beside the refusal.
  expect(screen.getAllByRole('alert').filter(alert => alert.textContent === 'Max Wait must not exceed Max Idle.')).toHaveLength(1);
});
