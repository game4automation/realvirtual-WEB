// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2429: Runtime remains authored data and command-writable, without an
 * inspector row. Invalid stored values stay unchanged and visible in Problems.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Group } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ComponentSection, loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { intakeNativeBytes } from '../src/core/engine/rv-native-byte-intake';
import { buildVariant } from '../src/core/engine/rv-parametric-family';
import { clearProblemsOfCode, getProblem } from '../src/core/hmi/problems-store';
import '../src/core/hmi/rv-parametric-values-field';

await Promise.all([
  import('../src/core/hmi/rv-parametric-values-editor'),
  import('../src/core/hmi/rv-parametric-params-editor'),
  import('../src/core/hmi/rv-inspector-adapters').then(m => m.loadRuleAdapters()),
  loadFieldGroups(),
]);

const disposals: (() => void)[] = [];
afterEach(() => {
  cleanup(); setActiveAssetContext(null);
  for (const dispose of disposals.splice(0)) dispose();
  clearProblemsOfCode('parametric-runtime-unknown');
  clearProblemsOfCode('consent-required');
  vi.restoreAllMocks();
});

function fixture(Runtime?: unknown, consumedOnly = true) {
  const data = { ApiVersion: 1, Params: [{ Name: 'W', Label: 'Width', Type: 'number', Default: 100 }],
    Values: { W: 100 }, Code: '', ...(Runtime === undefined ? {} : { Runtime }) };
  const node = new Group(); node.name = 'Family';
  node.userData.realvirtual = { ParametricComponent: data };
  setNodeId(node, 'hidden-runtime-family');
  const registry = new NodeRegistry(); registry.registerNode('Family', node); registry.registerNodeId(node);
  const viewer = { currentModelRoot: node, registry, signalStore: null, runtime: null, simTime: 0,
    on: () => () => {}, onBeforeFrame: () => () => {}, getPlugin: () => undefined,
    markRenderDirty() {}, markShadowsDirty() {}, emit() {},
    modes: { activeMode: 'editor' },
  } as unknown as RVViewer;
  const doc = scratchAssetDocument(viewer);
  setActiveAssetContext({ viewer, doc }); disposals.push(() => doc.dispose());
  const onFieldEdit = vi.fn();
  const view = render(<ComponentSection nodePath="Family" componentType="ParametricComponent" data={data}
    overriddenFields={new Set()} consumedOnly={consumedOnly} onFieldEdit={onFieldEdit}
    onFieldReset={() => {}} onResetComponent={() => {}} viewer={viewer} signalStore={null} />);
  return { data, node, viewer, doc, onFieldEdit, ...view };
}

function expectNoRuntimeRow(container: HTMLElement) {
  expect(container.querySelector('[data-field="Runtime"]')).toBeNull();
  expect(screen.queryByText('Runtime', { exact: true })).toBeNull();
  expect(screen.queryByRole('combobox', { name: 'Runtime' })).toBeNull();
  expect(screen.queryByLabelText('Runtime', { exact: true })).toBeNull();
  expect(screen.queryByTestId('rv-parametric-runtime-hint')).toBeNull();
}

describe.each([true, false])('hidden Runtime (consumedOnly: %s)', consumedOnly => {
  it.each(['Sandbox', 'Three', undefined])('keeps Runtime %s and parameter edits without exposing a runtime control', async runtime => {
    const f = fixture(runtime, consumedOnly);
    // Isolate the unchanged generation command: use its real document field writer
    // so the test checks both the inspector arguments and persisted component data.
    const execute = vi.spyOn(commandRegistry, 'execute').mockImplementation(async (id, args) => {
      expect(id).toBe('editor.setParametricParams');
      const a = args as { address: string; values: string };
      await f.doc.setField('Family', 'ParametricComponent', 'Values', JSON.parse(a.values), f.data.Values);
      return { ok: true, value: {} };
    });
    const input = await screen.findByRole('textbox', { name: /Width/ });
    expectNoRuntimeRow(f.container);
    expect(Object.hasOwn(f.data, 'Runtime')).toBe(runtime !== undefined);
    expect(f.data.Runtime).toBe(runtime);
    const before = JSON.stringify(f.data);
    expect(f.onFieldEdit).not.toHaveBeenCalled();
    expect(f.doc.toDraft().ops).toEqual([]);
    await act(async () => {
      fireEvent.change(input, { target: { value: '200' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await f.doc.whenIdle();
    });
    expect(execute).toHaveBeenCalledExactlyOnceWith('editor.setParametricParams',
      { address: '#hidden-runtime-family', values: '{"W":200}' }, { origin: 'ui', viewer: f.viewer });
    const saved = f.node.userData.realvirtual.ParametricComponent;
    expect(saved.Values).toEqual({ W: 200 });
    expect(JSON.stringify({ ...saved, Values: { W: 100 } })).toBe(before);
    expect(Object.hasOwn(saved, 'Runtime')).toBe(runtime !== undefined);
    expect(saved.Runtime).toBe(runtime);
    expect(f.doc.toDraft().ops.every(op => op.kind !== 'setField' || op.fieldName !== 'Runtime')).toBe(true);
    expectNoRuntimeRow(f.container);
  });
});

describe('unknown stored Runtime', () => {
  it.each([null, 'Gpu'])('reports %j in Problems, refuses generation and preserves stored data and geometry', async runtime => {
    const f = fixture(runtime);
    const savedGeometry = new Group(); savedGeometry.name = '_Generated'; f.node.add(savedGeometry);
    const before = JSON.stringify(f.node.userData.realvirtual);
    await act(async () => { await intakeNativeBytes(undefined, { root: f.node }); });
    expect(getProblem('parametric-generation:unknown-runtime:Family')).toMatchObject({
      code: 'parametric-runtime-unknown', severity: 'warning', nodePath: 'Family',
      detail: `Unknown runtime ${runtime} on "Family": the rule code is not run and the saved geometry is kept.`,
    });
    expect(await buildVariant(f.node)).toMatchObject({ ok: false, error: { stage: 'input', code: 'invalid-input' } });
    expect(JSON.stringify(f.node.userData.realvirtual)).toBe(before);
    expect(f.node.children).toEqual([savedGeometry]);
    expect(f.onFieldEdit).not.toHaveBeenCalled();
    expect(f.doc.toDraft().ops).toEqual([]);
    expectNoRuntimeRow(f.container);
  });
});
