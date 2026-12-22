// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import '../src/features/primitive.body';
import { Group } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { RVViewer } from '../src/core/rv-viewer';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { primitiveDefaults, registerPrimitiveComponent } from '../src/core/engine/rv-primitive';
import { getGeometryRecipeWriter, registerGeometryRecipeWriter } from '../src/core/editor/rv-geometry-recipe';
import { ComponentSection, loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { registerPrimitiveFieldRenderers } from '../src/core/hmi/rv-primitive-field-renderer';

const previousWriter = getGeometryRecipeWriter('primitive');
beforeEach(async () => {
  // ComponentSection applies visibleWhen on first render only once field groups are loaded.
  await loadFieldGroups();
  localStorage.clear();
  registerPrimitiveComponent(); registerPrimitiveFieldRenderers();
  registerGeometryRecipeWriter('primitive', async () => {});
});
afterEach(() => { cleanup(); setActiveEditTarget(null); registerGeometryRecipeWriter('primitive', previousWriter); });

function fixture(shape = 'Box', refusal?: 'hmi' | 'test-run', error?: string, missing: string[] = []) {
  const root = new Group(); root.name = 'Part';
  for (const name of ['Snap-XN-existing', 'Snap-XP-existing', 'Snap-XP-other']) {
    const snap = new Group(); snap.name = name; root.add(snap);
  }
  const registry = new NodeRegistry(); registry.registerNode('Part', root);
  const viewer = { registry, currentModelRoot: root, runtime: { state: 'detached' }, simTime: 0 } as unknown as RVViewer;
  const doc = { lockOwner: refusal === 'test-run' ? { kind: 'test-run' } : null } as AssetDocument;
  if (refusal !== 'hmi') setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: doc,
    setField() {}, unsetField() {}, withTransaction: async (_label, fn) => fn() });
  let current: Record<string, unknown> = { ...primitiveDefaults(shape), Length: 1234, Width: 678 };
  for (const field of missing) delete current[field];
  const commit = vi.fn(); const reset = vi.fn();
  function Inspector() {
    const [data, setData] = useState(current);
    return <ComponentSection nodePath="Part" componentType="Primitive" data={data} consumedOnly
      overriddenFields={new Set(Object.keys(data))} viewer={viewer} signalStore={null}
      onFieldEdit={(field, value) => { commit(field, value); current = { ...data, [field]: value }; setData(current); }}
      onFieldReset={reset} onResetComponent={() => {}}
      getFieldEditState={error ? field => field === 'Length' ? { kind: 'error', reason: error, revision: 1 } : undefined : undefined} />;
  }
  return { ...render(<Inspector />), commit, reset, data: () => current };
}

async function choose(field: string, value: string) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: field }));
  fireEvent.click(screen.getByRole('option', { name: value }));
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
}

describe('Primitive inspector presentation (9.8)', () => {
  it('uses the section visibility filter and retains values across a Box / Cylinder / Box round trip', async () => {
    const f = fixture();
    expect(screen.getByRole('textbox', { name: 'Length' })).toHaveProperty('value', '1234');
    expect(screen.queryByRole('textbox', { name: 'Diameter' })).toBeNull();
    await choose('Shape', 'Cylinder');
    expect(screen.queryByRole('textbox', { name: 'Length' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Width' })).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Height' })).toBeTruthy();
    await choose('Axis', 'Length');
    expect(screen.getByRole('textbox', { name: 'Length' })).toHaveProperty('value', '1234');
    expect(screen.queryByRole('textbox', { name: 'Height' })).toBeNull();
    await choose('Axis', 'Width');
    expect(screen.getByRole('textbox', { name: 'Width' })).toHaveProperty('value', '678');
    await choose('Shape', 'Box');
    expect(f.data()).toMatchObject({ Length: 1234, Width: 678 });
    expect(screen.getByRole('textbox', { name: 'Length' })).toHaveProperty('value', '1234');
    expect(screen.queryByRole('combobox', { name: 'Axis' })).toBeNull();
  });

  it.each(['Box', 'Plate', 'Cylinder', 'Tube', 'Sphere', 'Cone'])('shows only the relevant rows for %s', shape => {
    fixture(shape);
    for (const field of ['Length', 'Width', 'Height', 'Diameter', 'TopDiameter', 'WallThickness', 'Segments']) {
      expect(!!screen.queryByRole('textbox', { name: field }), field).toBe(({ Box: ['Length', 'Width', 'Height'], Plate: ['Length', 'Width', 'Height'],
        Cylinder: ['Height', 'Diameter', 'Segments'], Tube: ['Height', 'Diameter', 'WallThickness', 'Segments'],
        Sphere: ['Diameter', 'Segments'], Cone: ['Height', 'Diameter', 'TopDiameter', 'Segments'] } as Record<string, string[]>)[shape].includes(field));
    }
    expect(screen.getAllByText('mm').length).toBeGreaterThan(0);
  });

  it('blocks wall thickness at the input, validates integer segments and commits with Enter through the row callback', () => {
    const f = fixture('Tube');
    const wall = screen.getByRole('textbox', { name: 'WallThickness' });
    fireEvent.change(wall, { target: { value: '100' } }); fireEvent.keyDown(wall, { key: 'Enter' });
    expect(screen.getByRole('alert').textContent).toMatch(/less than half Diameter/);
    expect(f.commit).not.toHaveBeenCalled();
    fireEvent.change(wall, { target: { value: '20' } });
    expect(f.commit).not.toHaveBeenCalled();
    fireEvent.keyDown(wall, { key: 'Enter' });
    expect(f.commit).toHaveBeenLastCalledWith('WallThickness', 20);
    const segments = screen.getByRole('textbox', { name: 'Segments' });
    fireEvent.change(segments, { target: { value: '32.5' } }); fireEvent.blur(segments);
    expect(screen.getByRole('alert').textContent).toBe('Enter a whole number');
    expect(f.commit).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'reset WallThickness to default' }));
    expect(f.reset).toHaveBeenCalledWith('WallThickness');
  });

  it.each([false, true])('blocks a Tube diameter at twice the effective wall thickness (default wall: %s)', missingWall => {
    const f = fixture('Tube', undefined, undefined, missingWall ? ['WallThickness'] : []);
    if (!missingWall) {
      const wall = screen.getByRole('textbox', { name: 'WallThickness' });
      fireEvent.change(wall, { target: { value: '20' } });
      fireEvent.keyDown(wall, { key: 'Enter' });
    }
    f.commit.mockClear();
    const thickness = missingWall ? Number(primitiveDefaults('Tube').WallThickness) : 20;
    const diameter = screen.getByRole('textbox', { name: 'Diameter' });
    for (const value of [2 * thickness, thickness]) {
      fireEvent.change(diameter, { target: { value: String(value) } });
      fireEvent.keyDown(diameter, { key: 'Enter' });
      expect(screen.getByRole('alert').textContent).toBe('Diameter must be more than twice WallThickness.');
      expect(f.commit).not.toHaveBeenCalled();
    }
    fireEvent.change(diameter, { target: { value: String(2 * thickness + 1) } });
    fireEvent.keyDown(diameter, { key: 'Enter' });
    expect(f.commit).toHaveBeenLastCalledWith('Diameter', 2 * thickness + 1);
  });

  it('offers snap types from the open document while retaining free text and keyboard commit', async () => {
    const f = fixture();
    expect(screen.queryByRole('textbox', { name: 'SnapTypeId' })).toBeNull();
    await choose('Snaps', 'FlowX');
    const input = screen.getByLabelText('SnapTypeId');
    const list = document.getElementById(input.getAttribute('list')!)!;
    expect([...list.querySelectorAll('option')].map(o => o.value)).toEqual(['existing', 'other']);
    f.commit.mockClear();
    fireEvent.change(input, { target: { value: 'invalid type' } }); fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('alert').textContent).toMatch(/without whitespace/);
    expect(f.commit).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: 'custom' } }); fireEvent.keyDown(input, { key: 'Enter' });
    expect(f.commit).toHaveBeenLastCalledWith('SnapTypeId', 'custom');
  });

  it('keeps a rejected write visible beside the standard row and exposes its reset callback', () => {
    const f = fixture('Box', undefined, 'Geometry could not be rebuilt');
    expect(screen.getByTestId('variant-field-error').textContent).toBe('Geometry could not be rebuilt');
    fireEvent.click(screen.getByRole('button', { name: 'reset Length to default' }));
    expect(f.reset).toHaveBeenCalledWith('Length');
    expect(f.commit).not.toHaveBeenCalled();
  });

  it('keeps an unset Plate height visible with its effective 20 mm default without writing it', () => {
    const f = fixture('Plate', undefined, undefined, ['Height']);
    expect(screen.getByRole('textbox', { name: 'Height' })).toHaveProperty('value', '20');
    expect(f.data()).not.toHaveProperty('Height');
    expect(f.commit).not.toHaveBeenCalled();
  });

  it.each(['hmi', 'test-run'] as const)('shows a readonly reason and no editor for %s', mode => {
    const f = fixture('Tube', mode);
    expect(screen.queryByRole('textbox')).toBeNull(); expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getAllByTestId('geometry-recipe-readonly-reason')[0].textContent).toMatch(mode === 'hmi' ? /asset editor/ : /Stop the test run/);
    const reset = screen.getByRole('button', { name: 'reset WallThickness to default' });
    expect(reset).toHaveProperty('disabled', true); fireEvent.click(reset);
    expect(f.commit).not.toHaveBeenCalled(); expect(f.reset).not.toHaveBeenCalled();
  });
});
