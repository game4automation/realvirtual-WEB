// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Group, Object3D } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { objectToGlb } from '../src/core/import/rv-import-object';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { forgetSavedRevisions, saveDocument } from '../src/core/editor/rv-save-document';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { ComponentSection, loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';

// Keep the real save, exporter, document ops and loaded component. Only the
// destination and thumbnail are replaced, like editor-save-authored-names.test.ts.
const h = vi.hoisted(() => ({ backend: null as null | Record<string, unknown> }));
vi.mock('../src/core/project/project-store', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/project/project-store')>();
  return {
    ...actual,
    getProjectStore: () => h.backend
      ? { getBackend: () => h.backend, getProject: () => ({ id: 'prj_vector_default', documents: [] }) }
      : actual.getProjectStore(),
  };
});
vi.mock('../src/core/thumbnails/rv-thumbnail-write', async () =>
  (await import('./helpers/mock-thumbnail-write')).mockThumbnailWriteModule());

let handle: TestViewerHandle | undefined;
let doc: AssetDocument | undefined;
afterEach(() => {
  cleanup(); setActiveAssetContext(null);
  doc?.dispose(); doc = undefined;
  handle?.dispose(); handle = undefined;
  h.backend = null; forgetSavedRevisions('vector-default-test');
  resetProblemsForTests(); vi.restoreAllMocks();
});

function savedZone(bytes: Uint8Array): Record<string, unknown> {
  const { json } = parseGlbChunks(bytes.slice().buffer as ArrayBuffer) as unknown as {
    json: { nodes: Array<{ name?: string; extras?: { realvirtual?: { Zone?: Record<string, unknown> } } }> };
  };
  const zone = json.nodes.find(node => node.name === 'Effect')?.extras?.realvirtual?.Zone;
  expect(zone).toBeDefined();
  return zone!;
}

describe('schema-default vector editor persistence (plan-2477 C1, inspector-editors 11)', () => {
  it('keeps Zone.Center absent through opening, unchanged blur/Enter and a real save, then saves the full edited vector', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer; viewer.loop.stop();
    const root = new Group(); root.name = 'VectorAsset';
    const effect = new Object3D(); effect.name = 'Effect';
    effect.userData.realvirtual = { Zone: { Detect: true } }; root.add(effect);
    // The production authoring load, followed by the same inspector section
    // and document-save path used by the asset editor. No mock serializer.
    await viewer.loadModel('vector-default.glb', {
      data: await objectToGlb(root), preserveHierarchy: true, preserveAuthoringHierarchy: true,
    });
    await viewer.whenSceneReady(); await loadFieldGroups();
    const nodePath = 'VectorAsset/Effect';
    const node = viewer.registry!.getNode(nodePath)!;
    expect(node).toBeTruthy();
    const data = node.userData.realvirtual.Zone as Record<string, unknown>;
    expect(data).not.toHaveProperty('Center'); expect(data).not.toHaveProperty('Size');
    const document = doc = scratchAssetDocument(viewer, 'VectorAsset');
    setActiveAssetContext({ viewer, doc: document });
    persistCollapsed('rv-inspector-section-collapsed', `${nodePath}:Zone`, false);
    persistCollapsed('rv-inspector-collapsed', `${nodePath}:Zone`, false);
    persistCollapsed('rv-inspector-group-collapsed', 'Zone:Detection', false);
    const onFieldEdit = vi.fn((field: string, value: unknown) => {
      void document.setField(nodePath, 'Zone', field, value, viewer.registry!.getNode(nodePath)!.userData.realvirtual.Zone[field]);
    });
    render(createElement(ComponentSection, {
      viewer, signalStore: viewer.signalStore, nodePath, componentType: 'Zone', data,
      consumedOnly: true, overriddenFields: new Set<string>(), onFieldEdit,
      onFieldReset: () => {}, onResetComponent: () => {},
    }));
    const x = await screen.findByRole('textbox', { name: 'Center x' }) as HTMLInputElement;
    expect(x.value).toBe('0');
    for (const axis of ['x', 'y', 'z']) {
      const input = screen.getByRole('textbox', { name: `Center ${axis}` });
      fireEvent.focus(input); fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.blur(input);
    }
    expect(onFieldEdit).not.toHaveBeenCalled();
    expect(document.document.opCount).toBe(0); expect(data).not.toHaveProperty('Center');
    // A metadata edit makes Save serialize even though no component field was edited.
    document.renameDocument('VectorAssetSaved');
    const writes: Array<{ path: string; bytes: Uint8Array }> = [];
    h.backend = {
      kind: 'browser', id: 'vector-default-test', writable: true, isActive: true,
      async writeDocument(ref: string | { path: string }, bytes: Uint8Array) {
        writes.push({ path: typeof ref === 'string' ? ref : ref.path, bytes: bytes.slice() });
        return { revision: `rev-${writes.length}` };
      },
      async readDocument() { return null; }, async readDocumentUrl() { return null; },
      async listDocuments() { return []; },
    };
    expect(await saveDocument(viewer, document)).toMatchObject({ kind: 'saved' });
    expect(writes).toHaveLength(1);
    expect(savedZone(writes[0].bytes)).not.toHaveProperty('Center');
    expect(savedZone(writes[0].bytes)).not.toHaveProperty('Size');
    expect(data).not.toHaveProperty('Center');
    expect(onFieldEdit).not.toHaveBeenCalled();
    cleanup(); // Leaving the inspector must not turn display defaults into edits.
    expect(onFieldEdit).not.toHaveBeenCalled();

    render(createElement(ComponentSection, {
      viewer, signalStore: viewer.signalStore, nodePath, componentType: 'Zone', data,
      consumedOnly: true, overriddenFields: new Set<string>(), onFieldEdit,
      onFieldReset: () => {}, onResetComponent: () => {},
    }));
    const edited = await screen.findByRole('textbox', { name: 'Center x' });
    fireEvent.change(edited, { target: { value: '-25.5' } });
    fireEvent.keyDown(edited, { key: 'Enter' });
    await document.whenIdle();
    expect(onFieldEdit).toHaveBeenCalledExactlyOnceWith('Center', { x: -25.5, y: 0, z: 0 });
    // Document executors replace the component object on write so inspector
    // memoisation sees a new identity. Read the authored state from the registry.
    const current = viewer.registry!.getNode(nodePath)!.userData.realvirtual.Zone;
    expect(current).not.toBe(data);
    expect(current.Center).toEqual({ x: -25.5, y: 0, z: 0 });
    expect(document.opsSince(0)).toEqual(expect.arrayContaining([expect.objectContaining({
      kind: 'setField', componentType: 'Zone', fieldName: 'Center', value: { x: -25.5, y: 0, z: 0 },
    })]));
    expect(await saveDocument(viewer, document)).toMatchObject({ kind: 'saved' });
    expect(writes).toHaveLength(2); expect(writes[1].path).toBe(writes[0].path);
    expect(savedZone(writes[1].bytes).Center).toEqual({ x: -25.5, y: 0, z: 0 });
    expect(savedZone(writes[1].bytes)).not.toHaveProperty('Size');
  }, 60_000);
});
