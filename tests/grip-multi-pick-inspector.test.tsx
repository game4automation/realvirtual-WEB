// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Object3D, Scene, Vector3 } from 'three';
import { RVGrip } from '../src/core/engine/rv-grip';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { FieldRow } from '../src/core/hmi/rv-field-row';
import { fieldRejection } from '../src/core/hmi/component-commands';
import type { RVViewer } from '../src/core/rv-viewer';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const descriptor = loadSchemaFromSpec('Grip').MaxPickCount;
const input = () => screen.getByRole('textbox') as HTMLInputElement;
function row(value: number, onEdit: (value: unknown) => void) {
  return <FieldRow fieldName="MaxPickCount" value={value} descriptor={descriptor}
    status="consumed" isOverridden={false} viewer={null} signalStore={null} unit={descriptor.unit}
    validate={next => fieldRejection('Grip', 'MaxPickCount', next, { MaxPickCount: value })}
    onEdit={onEdit} onReset={() => {}} />;
}

describe('Grip.MaxPickCount inspector', () => {
  it.each([['0', 1], ['0.5', 1], ['65', 64], ['64.5', 64]] as const)
    ('visibly clamps %s to %i before integer validation and commit', (draft, expected) => {
      const edit = vi.fn(); render(row(6, edit));
      expect(descriptor).toMatchObject({ type: 'number', integer: true, min: 1, max: 64, step: 1 });
      expect(input().min).toBe('1'); expect(input().max).toBe('64');
      expect(screen.getByTestId('rv-number-range').textContent).toBe('1…64');
      expect(screen.getByText('pcs')).toBeTruthy();
      fireEvent.change(input(), { target: { value: draft } });
      expect(edit).not.toHaveBeenCalled();
      fireEvent.keyDown(input(), { key: 'Enter' });
      expect(edit).toHaveBeenCalledExactlyOnceWith(expected);
      expect(input().value).toBe(String(expected));
    });

  it.each(['2.5', 'parts'])('rejects %s without committing a change', draft => {
    const edit = vi.fn(); render(row(1, edit));
    fireEvent.change(input(), { target: { value: draft } });
    fireEvent.keyDown(input(), { key: 'Enter' }); fireEvent.blur(input());
    expect(edit).not.toHaveBeenCalled();
    if (draft === '2.5') expect(screen.getByRole('alert').textContent).toBe('Expected an integer');
  });

  it('commits 6 through document history; undo and redo update the running grip and its next pick', async () => {
    const scene = new Scene(), node = new Object3D(); node.name = 'Grip'; scene.add(node);
    node.userData.realvirtual = { Grip: { MaxPickCount: 1 } };
    const grip = new RVGrip(node), registry = new NodeRegistry();
    registry.registerNode('Grip', node); registry.register('Grip', 'Grip', grip);
    const viewer = {
      scene, registry, signalStore: null, transportManager: null, currentModelRoot: scene, drives: [],
      markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on() { return () => {}; },
      rebuildGroupedBvh() {}, refitRaycastSubtrees() {}, rebuildIKPaths() {},
      getPlugin: () => undefined, buildMeshBvhsAsync() {}, selectionManager: { select() {} },
    } as unknown as RVViewer;
    const doc = scratchAssetDocument(viewer, 'GripCount');
    const parts = Array.from({ length: 6 }, () => {
      const n = new Object3D(); scene.add(n);
      return new RVMovingUnit(n, 'test', new Vector3(0.01, 0.01, 0.01));
    });
    grip.allMUs = () => parts;
    let pending: Promise<void> | undefined;
    const edit = vi.fn((value: unknown) => {
      pending = doc.setFieldAwaited('Grip', 'Grip', 'MaxPickCount', value, grip.MaxPickCount);
    });
    const view = render(row(grip.MaxPickCount, edit));
    try {
      fireEvent.change(input(), { target: { value: '6' } });
      await waitFor(() => expect(grip.MaxPickCount).toBe(6));
      await pending;
      view.rerender(row(grip.MaxPickCount, edit));
      expect(edit).toHaveBeenCalledWith(6);
      expect(node.userData.realvirtual.Grip.MaxPickCount).toBe(6);
      grip.pick(); expect(grip.grippedMUs).toHaveLength(6); grip.reset();

      await act(async () => { await doc.undo(); });
      view.rerender(row(grip.MaxPickCount, edit));
      expect(grip.MaxPickCount).toBe(1); expect(input().value).toBe('1');
      grip.pick(); expect(grip.grippedMUs).toHaveLength(1); grip.reset();

      await act(async () => { await doc.redo(); });
      view.rerender(row(grip.MaxPickCount, edit));
      expect(grip.MaxPickCount).toBe(6); expect(input().value).toBe('6');
      grip.pick(); expect(grip.grippedMUs).toHaveLength(6);
    } finally { doc.dispose(); }
  });
});
