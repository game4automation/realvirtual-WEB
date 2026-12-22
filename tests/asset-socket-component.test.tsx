// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D, Scene } from 'three';
import '../src/core/engine/rv-robot-ik';
import '../src/core/hmi/rv-asset-socket-field';
import { getCapabilities, getRegisteredFactories, getSchemaDefaults, getTypesWithCapability, loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { knownSnapTypes } from '../src/core/hmi/rv-asset-socket-field-renderer';
import { StringListEditor, stringListRefusal } from '../src/core/hmi/rv-string-list-editor';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

afterEach(() => { cleanup(); resetProblemsForTests(); });

function section(data: Record<string, unknown> = {}) {
  const onFieldEdit = vi.fn();
  render(<ComponentSection nodePath="Asset/Socket" componentType="AssetSocket" data={data}
    overriddenFields={new Set()} consumedOnly={true} onFieldEdit={onFieldEdit}
    onFieldReset={() => {}} onResetComponent={() => {}} viewer={null} signalStore={null} />);
  return onFieldEdit;
}

describe('AssetSocket component and standard editors', () => {
  it('is addable with schema defaults, claims its node and has no runtime factory', async () => {
    expect(getTypesWithCapability('authorable')).toContain('AssetSocket');
    expect(getCapabilities('AssetSocket')).toMatchObject({ claimsNode: true, bake: 'merge' });
    expect(getRegisteredFactories().has('AssetSocket')).toBe(false);
    const root = new Group(); root.name = 'Asset';
    const socket = new Object3D(); socket.name = 'Socket'; root.add(socket);
    const scene = new Scene(); scene.add(root);
    const registry = new NodeRegistry(); root.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
    const viewer = { scene, registry, signalStore: null, transportManager: null,
      get currentModelRoot() { return root; }, markRenderDirty() {}, markShadowsDirty() {}, emit() {}, rebuildGroupedBvh() {} };
    const doc = scratchAssetDocument(viewer);
    try {
      expect(doc.addComponent('Asset/Socket', 'AssetSocket', getSchemaDefaults('AssetSocket'))).toBe('AssetSocket');
      await doc.whenIdle();
      expect(socket.userData.realvirtual.AssetSocket).toEqual({ Accepts: ['robotflange'], Flip: false });
      await doc.undo(); expect(socket.userData.realvirtual.AssetSocket).toBeUndefined();
      await doc.redo(); expect(socket.userData.realvirtual.AssetSocket.Flip).toBe(false);
    } finally { doc.dispose(); }
  });

  it('shows default Accepts/Flip without writing, and commits an empty list and a boolean through the row', async () => {
    const data = {};
    const onEdit = section(data);
    expect((await screen.findByRole('combobox', { name: 'Accepts' })).textContent).toBe('robotflange');
    expect((screen.getByRole('checkbox', { name: 'Flip' }) as HTMLInputElement).checked).toBe(false);
    expect(onEdit).not.toHaveBeenCalled(); expect(data).toEqual({});
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Accepts' }));
    fireEvent.click(screen.getByRole('option', { name: 'robotflange' }));
    expect(onEdit).toHaveBeenCalledWith('Accepts', []);
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Flip' }));
    expect(onEdit).toHaveBeenCalledWith('Flip', true);
  });

  it('refuses unknown snap types at input; stored unknown values remain visible until replaced', () => {
    const onChange = vi.fn();
    expect(stringListRefusal(['not-a-snap-type'], knownSnapTypes(null))).toContain('not-a-snap-type');
    expect(stringListRefusal([], knownSnapTypes(null))).toBeNull();
    const view = render(<StringListEditor value={['not-a-snap-type']} options={knownSnapTypes(null)}
      onChange={onChange} ariaLabel="Accepts" />);
    expect(screen.getByRole('alert').textContent).toContain('not-a-snap-type');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(view.container.querySelector('input')!, { target: { value: 'another-unknown' } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: 'not-a-snap-type' }));
    expect(onChange).toHaveBeenCalledWith([]);
  });

  it('offers custom types declared by snap nodes in the document', () => {
    const root = new Group(); const snap = new Object3D(); snap.name = 'Snap-ZN-custom-tool'; root.add(snap);
    expect(knownSnapTypes({ currentModelRoot: root })).toContain('custom-tool');
  });

  it('loads an empty socket without a reference or Problems entry', async () => {
    const root = new Group(); root.name = 'Asset';
    const socket = new Object3D(); socket.name = 'Socket'; socket.userData.realvirtual = { AssetSocket: {} }; root.add(socket);
    root.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial())); // a mesh makes the production load bake
    const loaded = await loadBakedGLB('empty-socket.glb', new Scene(), {
      data: await objectToGlb(root), loadKinematicsSidecar: false,
    });
    const back = loaded.root.getObjectByName('Socket')!;
    expect(back).toBeTruthy(); expect(loaded.registry.isReferenceNode(back)).toBe(false);
    expect(getProblems()).toEqual([]);
  });
});
