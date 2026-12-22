// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2396 phase 1: the registry visibility of a component type also governs its signal-slot rows.
 * A slot that is bound in the document stays visible; a type without a rule is unchanged.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import '../src/core/engine/rv-mu-data-writer';
import '../src/core/engine/rv-barcode-reader';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { registerMUDataFieldRenderers } from '../src/core/hmi/rv-mu-data-field-renderers';

afterEach(cleanup);

function renderSection(componentType: string, data: Record<string, unknown>) {
  render(<ComponentSection
    nodePath="Cell/Station" componentType={componentType} data={data} overriddenFields={new Set()}
    consumedOnly={true} onFieldEdit={vi.fn()} onFieldReset={() => {}}
    onResetComponent={() => {}} viewer={null} signalStore={null}
  />);
}
const slotRow = (name: string) => screen.queryAllByText(name, { exact: false }).filter(el => el.textContent === name);

describe('slot rows follow registry visibility (plan-2396)', () => {
  it('hides the Value slots unless Source is Signal', () => {
    registerMUDataFieldRenderers();
    renderSection('MUDataWriter', { Source: 'Constant', Field: 'Code' });
    expect(slotRow('ValueInt')).toHaveLength(0);
    expect(slotRow('Written').length).toBeGreaterThan(0);
    cleanup();
    renderSection('MUDataWriter', { Source: 'Signal', Field: 'Code' });
    expect(slotRow('ValueInt').length).toBeGreaterThan(0);
  });

  it('keeps a bound slot visible even when the rule hides it', () => {
    registerMUDataFieldRenderers();
    renderSection('MUDataWriter', { Source: 'Constant', Field: 'Code', ValueInt: 'Signals/Count' });
    expect(slotRow('ValueInt').length).toBeGreaterThan(0);
    expect(slotRow('ValueFloat')).toHaveLength(0);
  });

  it('another component type without a rule keeps every slot row', () => {
    registerMUDataFieldRenderers();
    renderSection('BarcodeReader', { Field: 'Code' });
    for (const slot of ['Busy', 'ReadOK', 'NoRead', 'ReadCount']) expect(slotRow(slot).length).toBeGreaterThan(0);
  });
});
