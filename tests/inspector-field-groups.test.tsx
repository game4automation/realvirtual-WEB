// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2396 phase 1: schema `group` collects the editable rows of a component under collapsible
 * headings, operable by keyboard (a native button); a component without `group` is unchanged.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '../src/core/engine/rv-mu-data-writer';
import '../src/core/engine/rv-barcode-reader';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { ADVANCED_GROUP, chunkByGroup, fieldGroupOf, renderFieldGroups } from '../src/core/hmi/rv-field-groups';
import { registerMUDataFieldRenderers } from '../src/core/hmi/rv-mu-data-field-renderers';

import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { persistCollapsed } from '../src/core/hmi/collapse';

beforeAll(() => ensureUiMeta());
afterEach(cleanup);

async function renderSection(componentType: string, data: Record<string, unknown>) {
  render(<ComponentSection
    nodePath="Cell/Station" componentType={componentType} data={data} overriddenFields={new Set()}
    consumedOnly={true} onFieldEdit={vi.fn()} onFieldReset={() => {}}
    onResetComponent={() => {}} viewer={null} signalStore={null}
  />);
  if (componentType === 'MUDataWriter') await screen.findByRole('button', { name: 'Data' });
}

describe('inspector field groups (plan-2396)', () => {
  it('keeps a pending edit visible during hydration without changing persistence', () => {
    persistCollapsed('rv-inspector-group-collapsed', 'MUDataWriter:Data', true);
    const view = render(<div data-field="Field"><input defaultValue="Draft" /></div>);
    const input = view.container.querySelector('input');
    view.rerender(<>{renderFieldGroups('MUDataWriter', 'MUDataWriter', [['Field', 'Code']],
      () => <input defaultValue="Draft" />, () => {}, view.container, 'pending', () => ({ kind: 'confirm' }))}</>);
    expect(screen.getByRole('button', { name: 'Data' }).getAttribute('aria-expanded')).toBe('true');
    expect(view.container.querySelector<HTMLElement>('[data-field=Field]')!.hidden).toBe(false);
    expect(JSON.parse(localStorage.getItem('rv-inspector-group-collapsed')!)).toContain('MUDataWriter:Data');
    // The regular section test covers keyed editor identity across hydration.
    expect(input).not.toBeNull();
    persistCollapsed('rv-inspector-group-collapsed', 'MUDataWriter:Data', false);
  });
  it('reads the group of a schema field and chunks rows by group', () => {
    expect(fieldGroupOf('MUDataWriter', 'Sensor')).toBe('Trigger');
    expect(fieldGroupOf('MUDataWriter', 'Field')).toBe('Data');
    expect(fieldGroupOf('MUDataWriter', 'Written')).toBe('Signals');
    const chunks = chunkByGroup('MUDataWriter', [['Field', 1], ['Written', 2], ['Sensor', 3], ['Source', 4]] as const);
    expect(chunks.map(c => [c.group, c.entries.map(e => e[0])])).toEqual([
      ['Data', ['Field', 'Source']], ['Signals', ['Written']], ['Trigger', ['Sensor']],
    ]);
  });

  it('prefers inline descriptor groups, including an explicit empty group', () => {
    expect(fieldGroupOf('MUDataWriter', 'Field', { group: 'Inline' })).toBe('Inline');
    expect(fieldGroupOf('MUDataWriter', 'Field', { group: '' })).toBeNull();
  });

  it('a component without group renders no group headings', async () => {
    expect(chunkByGroup('MUSwitcher', [['SwitchToGroup', 'x']] as const)).toEqual([{ group: null, entries: [['SwitchToGroup', 'x']] }]);
    await renderSection('MUSwitcher', { SwitchToGroup: 'Tube' });
    expect(document.querySelector('[data-testid^="rv-field-group-"]')).toBeNull();
    expect(screen.getByText('Switch to group')).toBeTruthy();
  });

  it('shows the groups of MUDataWriter as collapsible headings, keyboard-operable buttons', async () => {
    registerMUDataFieldRenderers();
    await renderSection('MUDataWriter', { Field: 'Code', Source: 'Constant', Constant: 'x', TriggerOnEnter: true });
    const data = screen.getByRole('button', { name: 'Data' });
    const trigger = screen.getByRole('button', { name: 'Trigger' });
    expect(data.tagName).toBe('BUTTON');
    expect(data.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Field')).toBeTruthy();
    fireEvent.click(data);
    expect(data.getAttribute('aria-expanded')).toBe('false');
    expect(data.hasAttribute('aria-controls')).toBe(false);
    const body = document.querySelector<HTMLElement>('[data-field=Field]')!;
    expect(body.hidden).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(data);
    expect(data.getAttribute('aria-expanded')).toBe('true');
    expect(body.hidden).toBe(false);
  });
  it.each(['MUDataWriter', 'BarcodeReader'])('keeps standard slot rows mounted while groups toggle: %s', async (type) => {
    await renderSection(type, { Field: 'Code', Source: 'Signal', TriggerOnEnter: true });
    const trigger = await screen.findByRole('button', { name: 'Trigger' });
    const signals = await screen.findByRole('button', { name: 'Signals' });
    const row = (name: string) => document.querySelector<HTMLElement>(`[data-field="${name}"]`)!;
    const slot = row('Trigger');
    const feedbackName = type === 'MUDataWriter' ? 'Written' : 'Busy';
    const feedback = row(feedbackName);
    const editor = slot.firstElementChild;
    expect(slot.textContent).toContain('Trigger');
    fireEvent.click(trigger);
    expect(slot.hidden).toBe(true);
    expect(row('TriggerOnEnter').hidden).toBe(true);
    expect(feedback.hidden).toBe(false);
    fireEvent.click(signals);
    expect(feedback.hidden).toBe(true);
    fireEvent.click(trigger);
    expect(row('Trigger')).toBe(slot);
    expect(slot.firstElementChild).toBe(editor);
    expect(slot.hidden).toBe(false);
    expect(feedback.hidden).toBe(true);
    fireEvent.click(signals);
  });

  it('omits headings when all their rows are filtered out', async () => {
    render(<ComponentSection nodePath="Cell/Hidden" componentType="BarcodeReader"
      // Field must be stored: the filter alone does not create a Data row.
      data={{ Field: 'Code', TriggerOnEnter: true }} overriddenFields={new Set()} consumedOnly
      isFieldVisible={field => field === 'Field'} onFieldEdit={vi.fn()} onFieldReset={() => {}}
      onResetComponent={() => {}} viewer={null} signalStore={null} />);
    await screen.findByRole('button', { name: 'Data' });
    expect(screen.queryByRole('button', { name: 'Trigger' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Signals' })).toBeNull();
  });

});


it('places advanced rows last in their own collapsed block', () => {
  persistCollapsed('rv-inspector-group-collapsed', 'WebMuJoCoRegion:Physics', true);
  const entries = [['RegionEnabled', true], ['TimestepS', 0.01], ['ExitBandM', 0.5], ['LoadTreeMode', 'tree']] as const;
  expect(chunkByGroup('WebMuJoCoRegion', entries).map(c => [c.group, c.entries.map(e => e[0])])).toEqual([
    ['Physics', ['RegionEnabled', 'TimestepS']], ['Model', ['LoadTreeMode']], [ADVANCED_GROUP, ['ExitBandM']],
  ]);
  const view = render(<>{renderFieldGroups('WebMuJoCoRegion', 'WebMuJoCoRegion', entries,
    entry => <span>{entry[0]}</span>, () => {})}</>);
  expect(view.container.querySelector<HTMLElement>('[data-field="ExitBandM"]')!.hidden).toBe(true);
  expect(view.container.querySelector<HTMLElement>('[data-field="RegionEnabled"]')!.hidden).toBe(true);
  persistCollapsed('rv-inspector-group-collapsed', 'WebMuJoCoRegion:Physics', false);
});
