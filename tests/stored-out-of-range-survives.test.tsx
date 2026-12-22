// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { FieldRow } from '../src/core/hmi/rv-field-row';
import { Object3D, Scene } from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import type { RVViewer } from '../src/core/rv-viewer';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { loadSchemaFromSpec, registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { McpCommandTools, setCommandStepHooks, setGatewayCommandClassesState } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';

const type = 'PackPattern';
const stored = { Columns: 0, Rows: 3, Layers: 1, FillOrder: 'RowMajor', ShowPreview: true };

async function fixture() {
  // Real GLB bytes exercise the same loader as the editor, without customer material.
  const source = new Scene(); source.name = 'Asset';
  const part = new Object3D(); part.name = 'Part'; source.add(part);
  part.userData.realvirtual = { [type]: structuredClone(stored) };
  const bytes = await new GLTFExporter().parseAsync(source, { binary: true }) as ArrayBuffer;
  const scene = new Scene();
  const { root, registry } = await loadBakedGLB('stored-out-of-range.glb', scene, { data: bytes, expectChunks: false });
  const node = root.getObjectByName('Part')!;
  const path = NodeRegistry.computeNodePath(node);
  // Same renderer-free document fixture as the component command and editor-save suites.
  const viewer = {
    scene, registry, currentModelRoot: root, signalStore: null, transportManager: null,
    modes: { activeMode: 'editor' }, drives: [], getPlugin: () => undefined,
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }), selectPaths() {}, clear() {} },
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on: () => () => {},
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {}, rebuildIKPaths() {},
  } as unknown as RVViewer;
  const doc = scratchAssetDocument(viewer);
  setActiveAssetContext({ viewer, doc });
  const tools = new McpCommandTools(() => viewer);
  const exec = async (fields: Record<string, unknown>) => JSON.parse(await tools.webExecute(
    'component.setFields', JSON.stringify({ path, type, props: JSON.stringify(fields) }),
  ));
  return { root, registry, node, doc, exec };
}

let env: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  await __clearDraftStoresForTests();
  registerComponentSchema(type, loadSchemaFromSpec(type));
  ensureComponentCommandsRegistered();
  ensureEditorCommandsRegistered();
  setCommandStepHooks(null);
  setGatewayCommandClassesState('none');
  env = await fixture();
});
afterEach(() => {
  cleanup();
  setActiveAssetContext(null);
  env?.doc.dispose();
});

function serializedComponent(bytes: ArrayBuffer): string {
  const length = new DataView(bytes).getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, length)));
  return JSON.stringify(json.nodes.find((node: { name?: string }) => node.name === 'Part').extras.realvirtual[type]);
}

describe('stored values outside field limits (plan-2407 9.4)', () => {
  it('shows the loaded value below the schema minimum without clamping or writing it', () => {
    const descriptor = loadSchemaFromSpec(type).Columns;
    expect(descriptor.min).toBe(1);
    const onEdit = vi.fn();
    const opCount = env.doc.getSnapshot().opCount;
    const row = render(<FieldRow
      fieldName="Columns" value={env.node.userData.realvirtual[type].Columns}
      status="consumed" isOverridden={false} descriptor={descriptor}
      viewer={null} signalStore={null} onEdit={onEdit} onReset={() => {}}
    />);
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('0');
    row.unmount();
    expect(onEdit).not.toHaveBeenCalled();
    expect(env.node.userData.realvirtual[type]).toEqual(stored);
    expect(env.doc.getSnapshot().opCount).toBe(opCount);
  });

  it('loads the value unchanged, refuses another invalid write and permits repair', async () => {
    expect(env.node.userData.realvirtual[type]).toEqual(stored);
    const before = env.doc.getSnapshot().opCount;
    const refused = await env.exec({ Columns: -1 });
    expect(refused.value).toMatchObject({
      applied: {}, rejected: [{ field: 'Columns', reason: 'Minimum is 1' }],
    });
    expect(env.node.userData.realvirtual[type]).toEqual(stored);
    expect(env.doc.getSnapshot().opCount).toBe(before);

    // An unrelated field stays writable while Columns still violates its minimum.
    const other = await env.exec({ Rows: 4 });
    expect(other.value).toMatchObject({ applied: { Rows: 4 }, rejected: [] });
    expect(env.node.userData.realvirtual[type]).toEqual({ ...stored, Rows: 4 });

    const repaired = await env.exec({ Columns: 1 });
    expect(repaired.value).toMatchObject({ applied: { Columns: 1 }, rejected: [] });
    expect(env.node.userData.realvirtual[type]).toEqual({ ...stored, Columns: 1, Rows: 4 });
  });

  it('serializes untouched invalid component data byte-for-byte and reloads it unchanged', async () => {
    const before = JSON.stringify(env.node.userData.realvirtual[type]);
    const opCount = env.doc.getSnapshot().opCount;
    const bytes = await exportAssetGlb(env.root, 'Asset', null, null, { registry: env.registry });
    // Compare authored component bytes: a GLB export can add identity metadata elsewhere.
    expect(new TextEncoder().encode(serializedComponent(bytes))).toEqual(new TextEncoder().encode(before));
    expect(env.node.userData.realvirtual[type]).toEqual(stored);
    expect(env.doc.getSnapshot().opCount).toBe(opCount);
    const reloaded = await loadBakedGLB('stored-out-of-range-saved.glb', new Scene(), { data: bytes, expectChunks: false });
    expect(reloaded.root.getObjectByName('Part')!.userData.realvirtual[type]).toEqual(stored);
  });
});
