// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '../src/core/engine/rv-scene-loader';
import { getSignalSlotFields, loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { RVTransparency } from '../src/core/engine/rv-transparency';
import { NumberEditor } from '../src/core/hmi/rv-field-editors';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { makeInlineSlotFixture } from './_inline-slot-fixture';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';

afterEach(cleanup);

describe('Transparency standard inspector editors', () => {
  it('declares the numeric range and visibly clamps before committing', () => {
    const descriptor = loadSchemaFromSpec('Transparency').Opacity;
    expect(descriptor).toMatchObject({ type: 'number', default: 0.35, min: 0.05, max: 1, step: 0.05 });
    const commit = vi.fn();
    render(<NumberEditor value={0.35} min={descriptor.min} max={descriptor.max} step={descriptor.step} onChange={commit} />);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    for (const [draft, expected] of [['0', 0.05], ['2', 1]] as const) {
      commit.mockClear(); fireEvent.change(input, { target: { value: draft } });
      expect(commit).not.toHaveBeenCalled(); fireEvent.keyDown(input, { key: 'Enter' });
      expect(commit).toHaveBeenLastCalledWith(expected); expect(Number(input.value)).toBe(expected);
    }
  });

  it('shows the unbound Bool output as a standard, bindable slot row in the editor', async () => {
    await ensureUiMeta();
    const f = makeInlineSlotFixture(); f.node.userData.realvirtual = { Transparency: {} };
    // Editor context: nothing is applied, but the slot is declared so the row is bindable.
    const instance = new RVTransparency(f.node);
    instance.init({ registry: f.registry, signalStore: f.store, authoring: true } as unknown as Parameters<RVTransparency['init']>[0]);
    f.registry.register('Transparency', f.nodePath, instance);
    const edit = vi.fn(); const data = f.node.userData.realvirtual.Transparency;
    render(<ComponentSection
      viewer={f.viewer} signalStore={f.store} nodePath={f.nodePath} componentType="Transparency"
      data={data} overriddenFields={new Set()} consumedOnly={false}
      onFieldEdit={edit} onFieldReset={() => {}} onResetComponent={() => {}}
    />);
    expect(getSignalSlotFields('Transparency')).toEqual([{ field: 'SignalTransparent', signal: 'PLCOutputBool', direction: 'plcOutput' }]);
    const row = screen.getByTestId(/^slot-row-.*SignalTransparent$/);
    expect(row.textContent).toContain('not linked');
    expect(within(row).getByLabelText('signal for SignalTransparent')).toBeTruthy();
    expect(within(row).queryByRole('textbox')).toBeNull();
    expect(data).toEqual({}); instance.dispose(); f.mgr.dispose();
  });
});
