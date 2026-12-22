// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Browser composition guard for the generic routes used by the inventory.
 * Real ComponentSection, FieldRow, slot model and standard editors render.
 * Spies call through to the real leaf components; no source scanning here. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { getRegisteredSchema, loadSchemaFromSpec, registerComponentSchema, type ComponentSchema } from '../src/core/engine/rv-component-registry';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { FieldEditor } from '../src/core/hmi/rv-field-editors';
import { ReferencePickerRow } from '../src/core/hmi/ReferencePickerRow';
import { SignalSlotRow } from '../src/core/hmi/rv-signal-slot-row';
import { fieldRendererRegistry, type FieldRendererProps } from '../src/core/hmi/rv-field-renderer-registry';
import { classifyInspectorEditors } from '../src/core/hmi/inspector-editor-classifier';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { makeInlineSlotFixture } from './_inline-slot-fixture';

vi.mock('../src/core/hmi/rv-field-editors', { spy: true });
vi.mock('../src/core/hmi/ReferencePickerRow', { spy: true });
vi.mock('../src/core/hmi/rv-signal-slot-row', { spy: true });

afterEach(() => { cleanup(); setActiveAssetContext(null); vi.clearAllMocks(); });

let sequence = 0;
const schema: ComponentSchema = {
  Slot: { type: 'componentRef', signal: 'PLCOutputBool' },
  InputSlot: { type: 'componentRef', signal: 'PLCInputFloat' },
  Target: { type: 'componentRef', refTarget: 'node' },
  Targets: { type: 'componentRefArray', refTarget: 'node' },
  Observed: { type: 'componentRef', refSignalTypes: ['PLCInputFloat', 'PLCOutputFloat'] },
  Amount: { type: 'number' }, Enabled: { type: 'boolean' },
  Choice: { type: 'enum', enumMap: { Alpha: 'Alpha', Beta: 'Beta' } },
  Caption: { type: 'string' }, Offset: { type: 'vector2' },
};

function fixture(componentType = `InjectedEditorDispatch${++sequence}`, descriptor = schema) {
  // No binding manager: exercises the real descriptor-driven unbound slot row.
  const f = makeInlineSlotFixture({ withManager: false });
  registerComponentSchema(componentType, descriptor);
  f.node.userData.realvirtual = { [componentType]: {} };
  setActiveAssetContext({ viewer: f.viewer, doc: {} as never });
  persistCollapsed('rv-inspector-section-collapsed', `${f.nodePath}:${componentType}`, false);
  const show = (data: Record<string, unknown>) => render(<ComponentSection
    componentType={componentType} nodePath={f.nodePath} data={data}
    viewer={f.viewer} signalStore={f.store} overriddenFields={new Set()} consumedOnly
    onFieldEdit={vi.fn()} onFieldReset={vi.fn()} onResetComponent={vi.fn()}
  />);
  return { ...f, componentType, show };
}

describe('generic inspector editor dispatch (plan-2446 R3)', () => {
  it.each(['absent', 'null', 'representative'] as const)('creates standard slot/picker rows with declared props (%s)', async state => {
    const f = fixture();
    const data = state === 'absent' ? {} : state === 'null'
      ? { Slot: null, InputSlot: null, Target: null, Targets: null, Observed: null }
      : { Slot: null, InputSlot: null, Target: { type: 'ComponentReference', path: 'Other', componentType: '' },
        Targets: [{ type: 'ComponentReference', path: 'Other', componentType: '' }], Observed: null };
    const before = structuredClone(data);
    f.show(data);
    await waitFor(() => {
      const rows = vi.mocked(SignalSlotRow).mock.calls.map(([props]) => props.row);
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ slot: 'Slot', type: 'bool', direction: 'plcOutput' }),
        expect.objectContaining({ slot: 'InputSlot', type: 'float', direction: 'plcInput' }),
      ]));
      const pickers = vi.mocked(ReferencePickerRow).mock.calls.map(([props]) => props);
      for (const [fieldName, target, array] of [
        ['Target', { kind: 'node' }, false], ['Targets', { kind: 'node' }, true],
        ['Observed', { kind: 'signal', signalTypes: ['PLCInputFloat', 'PLCOutputFloat'] }, false],
      ] as const) {
        expect(pickers).toEqual(expect.arrayContaining([expect.objectContaining({ fieldName, target, array,
          value: data[fieldName as keyof typeof data], nodePath: f.nodePath, viewer: f.viewer })]));
      }
      // The picker sits behind React.lazy: the spy can see its props one render before the
      // combobox is committed, so the DOM state is part of the same wait (no extra timeout).
      expect(screen.getByRole('button', { name: 'Target: choose node' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Targets: add node' })).toBeTruthy();
    });
    expect(screen.getByTestId('slot-row-.-mapped-signal-Slot')).toBeTruthy();
    expect(data).toEqual(before);
  });

  it('uses the registered component target rather than a universal node picker or the ODT target', async () => {
    const type = 'LogicStep_WaitForSensor';
    const original = getRegisteredSchema(type) ?? loadSchemaFromSpec(type);
    try {
      const f = fixture(type, { Sensor: { type: 'componentRef', refType: 'Drive' } });
      f.show({ Sensor: null });
      await screen.findByRole('button', { name: 'Sensor: choose Drive' });
      expect(vi.mocked(ReferencePickerRow).mock.calls.map(([props]) => props))
        .toEqual(expect.arrayContaining([expect.objectContaining({ fieldName: 'Sensor',
          target: { kind: 'component', componentType: 'Drive' }, array: false, value: null })]));
    } finally {
      cleanup();
      registerComponentSchema(type, original);
    }
  });

  it.each([undefined, null, 'stored'] as const)('renders number, bool, enum, string and Vector2 through the real field dispatcher (%s)', async state => {
    const f = fixture();
    f.show(state === 'stored'
      ? { Amount: 7, Enabled: true, Choice: 'Beta', Caption: 'Text', Offset: { x: 2, y: 3 } }
      : { Amount: state, Enabled: state, Choice: state, Caption: state, Offset: state });
    await waitFor(() => {
      const calls = vi.mocked(FieldEditor).mock.calls.map(([props]) => props);
      for (const [fieldName, fieldType] of [
        ['Amount', 'number'], ['Enabled', 'boolean'], ['Choice', 'enum'], ['Caption', 'string'], ['Offset', 'vector2'],
      ]) expect(calls).toEqual(expect.arrayContaining([expect.objectContaining({ fieldName, fieldType })]));
    });
    expect(screen.getByRole('checkbox', { name: 'Enabled' })).toBeTruthy();
    const choice = screen.getByText('Choice').closest('[data-field]') as HTMLElement;
    expect(within(choice).getByRole('combobox').textContent).toContain(state === 'stored' ? 'Beta' : String(state));
    for (const field of ['Amount', 'Caption', 'Offset']) {
      const row = screen.getByText(field).closest('[data-field]') as HTMLElement;
      expect(within(row).getAllByRole('textbox')).toHaveLength(field === 'Offset' ? 2 : 1);
    }
  });

  it('keeps a renderer injected for the same standard field as a custom-renderer review', async () => {
    const f = fixture();
    const first = f.show({ Amount: null, Target: null, Targets: [] });
    await screen.findByRole('button', { name: 'Target: choose node' });
    first.unmount();
    const Custom = ({ fieldName }: FieldRendererProps) => <span data-testid={`custom-${fieldName}`} />;
    const fields = ['Amount', 'Target', 'Targets', 'Slot'] as const;
    for (const fieldName of fields) fieldRendererRegistry.register({ componentType: f.componentType, fieldName, component: Custom });
    vi.clearAllMocks();
    f.show({ Amount: null, Target: null, Targets: [] });
    for (const field of ['Amount', 'Target', 'Targets']) expect(await screen.findByTestId(`custom-${field}`)).toBeTruthy();
    expect(vi.mocked(ReferencePickerRow).mock.calls.some(([props]) => ['Target', 'Targets'].includes(props.fieldName))).toBe(false);
    const findings = classifyInspectorEditors([{ componentType: f.componentType,
      schema: Object.fromEntries(fields.map(field => [field, schema[field]])),
      fields: Object.fromEntries(fields.map(field => {
        const renderer = fieldRendererRegistry.getRenderer(f.componentType, field);
        expect(renderer).toBe(Custom);
        return [field, { editor: `registered:${renderer!.name}`, absentEditor: 'custom', nullEditor: 'custom',
          registration: { kind: 'custom' as const, location: 'tests/inspector-editor-dispatch.test.tsx:1' } }];
      })),
    }]);
    for (const [field, rules] of [['Amount', [2]], ['Target', [2, 10]], ['Targets', [2, 10]], ['Slot', [2, 9]]] as const) {
      expect(findings[`${f.componentType}.${field}`]).toMatchObject({ kind: 'review', reason: 'custom renderer', rules });
    }
  });
});
