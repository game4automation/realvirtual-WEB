// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import { Group } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '../src/features/primitive.body';
import type { RVViewer } from '../src/core/rv-viewer';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { fieldHasRules, registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { primitiveDefaults, PRIMITIVE_SCHEMA } from '../src/core/engine/rv-primitive';
import { ensureUiMeta, registerUiMeta, uiMetaOf, uiTypeMetaOf } from '../src/core/engine/rv-ui-meta';
import { getGeometryRecipeWriter, registerGeometryRecipeWriter } from '../src/core/editor/rv-geometry-recipe';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { ruleRefusalFor } from '../src/core/hmi/rv-inspector-rules';
import { validateUiMeta } from '../src/core/engine/rv-field-rules';

const writer = getGeometryRecipeWriter('primitive');
beforeEach(async () => {
  localStorage.clear();
  await ensureUiMeta();
  registerGeometryRecipeWriter('primitive', async () => {});
  setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: { lockOwner: null } as AssetDocument,
    setField() {}, unsetField() {}, withTransaction: async (_label, fn) => fn() });
});
afterEach(() => { cleanup(); setActiveEditTarget(null); registerGeometryRecipeWriter('primitive', writer); });

function fixture(own: Record<string, unknown>) {
  const root = new Group(); root.name = 'Part';
  const registry = new NodeRegistry(); registry.registerNode('Part', root);
  const viewer = { registry, currentModelRoot: root, runtime: { state: 'detached' }, simTime: 0 } as unknown as RVViewer;
  const commit = vi.fn();
  function Inspector() {
    const [data, setData] = useState({ ...primitiveDefaults(String(own.Shape ?? 'Tube')), ...own });
    return <ComponentSection nodePath="Part" componentType="Primitive" data={data} consumedOnly
      overriddenFields={new Set()} viewer={viewer} signalStore={null}
      onFieldEdit={(field, value) => { commit(field, value); setData(previous => ({ ...previous, [field]: value })); }}
      onFieldReset={vi.fn()} onResetComponent={vi.fn()} />;
  }
  return { ...render(<Inspector />), commit };
}

async function enter(field: string, value: number) {
  await waitFor(() => expect(document.querySelector('[data-rules-ready]')).not.toBeNull());
  const input = await screen.findByRole('textbox', { name: field });
  fireEvent.change(input, { target: { value: String(value) } }); fireEvent.keyDown(input, { key: 'Enter' });
}

describe('Tube declarative rules retain renderer parity', () => {
  it.each([
    ['WallThickness', 50, 'WallThickness must be less than half Diameter.'],
    ['WallThickness', 70, 'WallThickness must be less than half Diameter.'],
    ['Diameter', 40, 'Diameter must be more than twice WallThickness.'],
    ['Diameter', 20, 'Diameter must be more than twice WallThickness.'],
  ] as const)('refuses %s = %s with its legacy field-specific text', async (field, value, message) => {
    const f = fixture({ Shape: 'Tube', Diameter: 100, WallThickness: 20 });
    await enter(field, value);
    expect(screen.getByRole('alert').textContent).toBe(message);
    expect(f.commit).not.toHaveBeenCalled();
    expect(ruleRefusalFor('Primitive_2', field, value, { Shape: 'Tube', Diameter: 100, WallThickness: 20 }, {})).toBe(message);
    await enter(field, field === 'WallThickness' ? 10 : 100);
    expect(screen.queryByRole('alert')).toBeNull();
    if (field === 'WallThickness') expect(f.commit).toHaveBeenLastCalledWith(field, 10);
  });

  it('blocks Shape Box -> Tube when the change activates a violation, and allows Cylinder', async () => {
    const f = fixture({ Shape: 'Box', Diameter: 100, WallThickness: 80 });
    const choose = async (shape: string) => {
      fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Shape' }));
      fireEvent.click(screen.getByRole('option', { name: shape }));
      await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    };
    await waitFor(() => expect(f.container.querySelector('[data-rules-ready]')).not.toBeNull());
    await choose('Tube');
    expect(screen.getByRole('alert').textContent).toBe('WallThickness must be less than half Diameter.');
    expect(f.commit).not.toHaveBeenCalled();
    expect(screen.getByRole('combobox', { name: 'Shape' }).textContent).toContain('Box');
    await choose('Cylinder');
    expect(f.commit).toHaveBeenLastCalledWith('Shape', 'Cylinder');
  });

  it('does not apply Tube rules to Box and resolves missing and null controls from defaults', () => {
    expect(ruleRefusalFor('Primitive', 'WallThickness', 80, { Shape: 'Box', Diameter: 100 }, {})).toBeNull();
    expect(ruleRefusalFor('Primitive', 'Diameter', 20, { Shape: 'Tube' }, {}))
      .toBe('Diameter must be more than twice WallThickness.');
    expect(ruleRefusalFor('Primitive', 'Diameter', 20, { Shape: 'Tube', WallThickness: null }, {}))
      .toBe('Diameter must be more than twice WallThickness.');
    expect(ruleRefusalFor('Primitive', 'WallThickness', 100, { Shape: null }, {})).toBeNull();
  });

  it('shows a warning rule on a standard number editor and commits the candidate', async () => {
    const type = 'InspectorWarningRule';
    registerComponentSchema(type, { Value: { type: 'number' }, Limit: { type: 'number' } });
    registerUiMeta(type, { rules: [{ id: 'advice', rule: 'lessOrEqual', left: 'Value', right: 'Limit',
      message: 'Consider a smaller value.', severity: 'warning' }] });
    const commit = vi.fn();
    render(<ComponentSection nodePath="Part" componentType={type} data={{ Value: 1, Limit: 10 }}
      consumedOnly overriddenFields={new Set()} viewer={null} signalStore={null}
      onFieldEdit={commit} onFieldReset={vi.fn()} onResetComponent={vi.fn()} />);
    // Wait for the section's lazy validation adapter before typing.
    await waitFor(() => expect(document.querySelector('[data-rules-ready]')).not.toBeNull());
    await enter('Value', 30);
    expect(commit).toHaveBeenLastCalledWith('Value', 30);
    expect(screen.getByRole('status').textContent).toContain('Consider a smaller value.');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('registers both rules alongside every existing inline field annotation', () => {
    const fields = Object.keys(PRIMITIVE_SCHEMA);
    expect(fieldHasRules('Primitive', 'Shape')).toBe(true);
    expect(validateUiMeta('Primitive', Object.fromEntries(fields.map(field => [field, uiMetaOf('Primitive', field) ?? {}])),
      uiTypeMetaOf('Primitive')?.rules, new Set(fields))).toEqual([]);
  });
});
