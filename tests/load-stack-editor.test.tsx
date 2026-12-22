// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2477 9.3a: shared vector controls and the standard node picker.
 * 9.3c: shared color controls and the centrally registered, bounded struct list.
 * 9.3b: shared MU-data path validation and immediate configuration updates. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import '@fontsource/inter/400.css';
import '@fontsource/inter/600.css';
import { Box, CssBaseline, ThemeProvider } from '@mui/material';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { inspectorLayoutSx } from '../src/core/hmi/rv-inspector-row';
import { Object3D } from 'three';
import '../src/features/load-stack.body';
import { registerMUDataFieldRenderers } from '../src/core/hmi/rv-mu-data-field-renderers';
import { RVLoadStack } from '../src/core/engine/rv-load-stack';

registerMUDataFieldRenderers();
import { getRawOdtDef, getSchemaDefaults, loadSchemaFromSpec, type FieldDescriptor } from '../src/core/engine/rv-component-registry';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { FieldRow } from '../src/core/hmi/rv-field-row';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { getFieldUnit } from '../src/core/hmi/rv-inspector-helpers';
import { FieldEditor } from '../src/core/hmi/rv-field-editors';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import '../src/core/hmi/rv-struct-list-field-descriptors';
import { makeInlineSlotFixture } from './_inline-slot-fixture';

beforeAll(ensureUiMeta);
afterEach(() => { cleanup(); setActiveAssetContext(null); setActiveEditTarget(null); vi.restoreAllMocks(); });

const schema = loadSchemaFromSpec('LoadStack');
function InspectorPanel({ children }: { children: ReactNode }) {
  return <ThemeProvider theme={rvDarkTheme}><CssBaseline />
    <Box data-testid="panel" sx={{ width: 320, ...inspectorLayoutSx(320) }}>{children}</Box>
  </ThemeProvider>;
}
function row(fieldName: string, value: unknown, descriptor: FieldDescriptor = schema[fieldName]) {
  const onEdit = vi.fn();
  render(<FieldRow fieldName={fieldName} value={value} descriptor={descriptor} unit={getFieldUnit('LoadStack', fieldName)}
    status="consumed" isOverridden={false} onEdit={onEdit} onReset={vi.fn()}
    viewer={null} signalStore={null} />);
  return onEdit;
}
const axis = (field: string, name: 'x' | 'y' | 'z') => screen.getByRole('textbox', { name: `${field} ${name}` }) as HTMLInputElement;

describe('LoadStack inspector (plan-2477 9.3a)', () => {
  it.each(['CartonSize', 'Offset'])('%s uses its schema default for absent/null values and commits the full vector', field => {
    for (const value of [undefined, null]) {
      const onEdit = row(field, value);
      const initial = structuredClone(schema[field].default) as { x: number; y: number; z: number };
      for (const name of ['x', 'y', 'z'] as const) {
        expect(axis(field, name).value).toBe(String(initial[name]));
        fireEvent.blur(axis(field, name));
      }
      expect(onEdit).not.toHaveBeenCalled();
      fireEvent.change(axis(field, 'x'), { target: { value: field === 'Offset' ? '-75,5' : '450' } });
      expect(onEdit).not.toHaveBeenCalled();
      fireEvent.keyDown(axis(field, 'x'), { key: 'Enter' });
      fireEvent.blur(axis(field, 'x'));
      expect(onEdit).toHaveBeenCalledExactlyOnceWith({ ...initial, x: field === 'Offset' ? -75.5 : 450 });
      expect(schema[field].default).toEqual(initial);
      cleanup();
    }
  });

  it.each(['CartonSize', 'Offset'])('%s refuses out-of-range axes through the existing row error without writing', field => {
    const descriptor = schema[field];
    const value = descriptor.default as { x: number; y: number; z: number };
    const onEdit = row(field, value);
    const label = axis(field, 'x').closest('.rv-inspector-row')!.querySelector('.MuiTypography-root')!;
    expect(label.getAttribute('title')).toBe(`${field} [mm]`);
    expect(label.textContent).not.toContain('mm');
    expect(screen.queryByTestId('rv-vector3-range')).toBeNull();
    for (const name of ['x', 'y', 'z'] as const) {
      const input = axis(field, name);
      expect(input.min).toBe(String(descriptor.min));
      expect(input.max).toBe(String(descriptor.max));
      for (const draft of [descriptor.min! - 1, descriptor.max! + 1]) {
        onEdit.mockClear();
        fireEvent.change(input, { target: { value: String(draft) } });
        expect(onEdit).not.toHaveBeenCalled();
        expect(input.getAttribute('aria-invalid')).toBe('true');
        fireEvent.blur(input);
        expect(screen.getByRole('alert').textContent).toBe(`Range ${descriptor.min}…${descriptor.max}`);
        expect(screen.getByRole('alert').closest('.rv-inspector-row')).toBe(input.closest('.rv-inspector-row'));
        expect(onEdit).not.toHaveBeenCalled();
        expect(input.value).toBe(String(draft));
        fireEvent.change(input, { target: { value: String(value[name] + 1) } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onEdit).toHaveBeenCalledExactlyOnceWith({ ...value, [name]: value[name] + 1 });
        expect(screen.queryByRole('alert')).toBeNull();
      }
    }
    expect(descriptor.default).toEqual(value);
  });

  it.each([['LoadStack', 'CartonSize'], ['Zone', 'Center']] as const)(
    '%s.%s keeps 400 visible in its value column at 320 px, without axis units or overflow', async (type, field) => {
      const onEdit = vi.fn();
      const { container } = render(<InspectorPanel>
        <FieldRow fieldName={field} componentType={type} value={{ x: 400, y: 400, z: 400 }}
          descriptor={loadSchemaFromSpec(type)[field]} unit={getFieldUnit(type, field)}
          status="consumed" isOverridden={false} onEdit={onEdit} onReset={vi.fn()} viewer={null} signalStore={null} />
      </InspectorPanel>);
      await document.fonts.ready;
      const panel = screen.getByTestId('panel').getBoundingClientRect();
      const inputs = (['x', 'y', 'z'] as const).map(name => axis(field, name));
      for (const input of inputs) {
        expect(input.value).toBe('400');
        expect(input.clientWidth).toBeGreaterThan(0);
        expect(input.closest('.MuiInputBase-root')?.textContent).not.toContain('mm');
        expect(input.scrollWidth).toBeLessThanOrEqual(input.clientWidth);
      }
      expect(Math.max(...inputs.map(input => input.getBoundingClientRect().width))
        - Math.min(...inputs.map(input => input.getBoundingClientRect().width))).toBeLessThan(1);
      const row = container.querySelector('.rv-inspector-row')!;
      expect(row.textContent).not.toContain('mm');
      expect(screen.queryByTestId('rv-vector3-range')).toBeNull();
      expect(screen.queryByTestId('rv-vector-label-range')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      const label = row.querySelector('.MuiTypography-root')!.getBoundingClientRect();
      expect(inputs[0].getBoundingClientRect().top).toBeLessThan(label.bottom);
      expect(inputs[0].getBoundingClientRect().left).toBeGreaterThanOrEqual(label.right);
      for (const element of [row, ...row.querySelectorAll('*')]) {
        const rect = element.getBoundingClientRect();
        expect(rect.left).toBeGreaterThanOrEqual(panel.left);
        expect(rect.right).toBeLessThanOrEqual(panel.right);
      }
      fireEvent.keyDown(inputs[0], { key: 'Tab' });
      fireEvent.blur(inputs[0]);
      expect(onEdit).not.toHaveBeenCalled();
    },
  );

  it('keeps the vector unit in the existing lazy label tooltip', async () => {
    await act(async () => { await import('../src/core/hmi/rv-field-tooltip'); });
    const onEdit = row('CartonSize', schema.CartonSize.default);
    const label = screen.getByText('Carton size').closest<HTMLElement>('[tabindex="0"]')!;
    act(() => { label.focus(); });
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toContain('mm'));
    expect(onEdit).not.toHaveBeenCalled();
  });

  // plan-2477 vs plan-2665 (orchestrator for Thomas, 07.12.): the shared Vector3 editor never draws
  // its unit, whoever declares one (mm, deg); the unit lives in the label tooltip of the row.
  it.each(['mm', 'deg'])('the shared Vector3 editor shows no visible %s unit', unit => {
    const { container } = render(<InspectorPanel>
      <FieldEditor fieldType="vector3" fieldName="Pos" unit={unit} editable value={{ x: 1, y: 2, z: 3 }} onChange={vi.fn()} />
    </InspectorPanel>);
    expect(container.querySelectorAll('input')).toHaveLength(3);
    expect(container.textContent).not.toContain(unit);
  });

  // plan-2477 (orchestrator for Thomas, 07.12.): the label's native title carries the unit,
  // for a Vector3 row and for a number row alike; a row without a unit keeps the bare field name.
  it.each([
    ['vector3', 'CartonSize', { x: 400, y: 300, z: 250 }, 'mm', 'CartonSize [mm]'],
    ['number', 'Speed', 250, 'mm/s', 'Speed [mm/s]'],
    ['number', 'Count', 3, undefined, 'Count'],
  ] as const)('a %s row names its unit in the label title (%s)', (type, fieldName, value, unit, title) => {
    const { container } = render(<InspectorPanel>
      <FieldRow fieldName={fieldName} value={value} descriptor={{ type } as FieldDescriptor} unit={unit}
        status="consumed" isOverridden={false} onEdit={vi.fn()} onReset={vi.fn()} viewer={null} signalStore={null} />
    </InspectorPanel>);
    const row = container.querySelector('.rv-inspector-row')!;
    expect(row.querySelector('.MuiTypography-root')!.getAttribute('title')).toBe(title);
    if (type === 'vector3') expect(row.querySelector('.rv-inspector-field')!.textContent).not.toContain('mm');
  });

  it('keeps a unitless direction readable in its existing single row at 320 px', async () => {
    const { container } = render(<InspectorPanel>
      <FieldRow fieldName="RayCastDirection" componentType="Sensor" value={{ x: 0, y: 1, z: 0 }}
        descriptor={loadSchemaFromSpec('Sensor').RayCastDirection}
        status="consumed" isOverridden={false} onEdit={vi.fn()} onReset={vi.fn()} viewer={null} signalStore={null} />
    </InspectorPanel>);
    const row = container.querySelector('.rv-inspector-row')!;
    await document.fonts.ready;
    const label = row.querySelector('.MuiTypography-root')!.getBoundingClientRect();
    for (const name of ['x', 'y', 'z'] as const) {
      const input = axis('RayCastDirection', name);
      expect(input.scrollWidth).toBeLessThanOrEqual(input.clientWidth);
      expect(input.getBoundingClientRect().top).toBeLessThan(label.bottom);
      expect(input.getBoundingClientRect().right).toBeLessThanOrEqual(row.getBoundingClientRect().right);
    }
  });

  it('keeps Vector2 axes in the value column without units or permanent range hints and refuses out-of-range drafts', async () => {
    const onEdit = vi.fn();
    render(<InspectorPanel>
      <FieldRow fieldName="Offset2" value={{ x: 400, y: 400 }}
        descriptor={{ type: 'vector2', unit: 'mm', min: -2000, max: 2000 }}
        status="consumed" isOverridden={false} onEdit={onEdit} onReset={vi.fn()} viewer={null} signalStore={null} />
    </InspectorPanel>);
    await document.fonts.ready;
    const row = axis('Offset2', 'x').closest('.rv-inspector-row')!;
    expect(row.textContent).not.toContain('mm');
    const label = row.querySelector('.MuiTypography-root')!.getBoundingClientRect();
    for (const name of ['x', 'y'] as const) {
      const input = axis('Offset2', name);
      expect(input.clientWidth).toBeGreaterThan(0);
      expect(input.getBoundingClientRect().top).toBeLessThan(label.bottom);
      expect(input.scrollWidth).toBeLessThanOrEqual(input.clientWidth);
      expect(input.value).toBe('400');
      fireEvent.change(input, { target: { value: '2001' } });
      expect(input.getAttribute('aria-invalid')).toBe('true');
      fireEvent.blur(input);
      expect(screen.getByRole('alert').textContent).toBe('Range -2000…2000');
      expect(onEdit).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: '450' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onEdit).toHaveBeenCalledExactlyOnceWith({ x: 400, y: 400, [name]: 450 });
      expect(screen.queryByRole('alert')).toBeNull();
      onEdit.mockClear();
    }
    expect(screen.queryByTestId('rv-number-range')).toBeNull();
  });

  it('preserves an invalid stored vector on mount and unchanged blur; refuses non-finite drafts', () => {
    const value = { x: 5, y: 300, z: 250 };
    const onEdit = row('CartonSize', value);
    expect(axis('CartonSize', 'x').value).toBe('5');
    fireEvent.blur(axis('CartonSize', 'x'));
    expect(onEdit).not.toHaveBeenCalled();
    for (const draft of ['Infinity', '1e999', '1.000,5']) {
      fireEvent.change(axis('CartonSize', 'y'), { target: { value: draft } });
      expect(axis('CartonSize', 'y').getAttribute('aria-invalid')).toBe('true');
      fireEvent.blur(axis('CartonSize', 'y'));
      expect(onEdit).not.toHaveBeenCalled();
      expect(axis('CartonSize', 'y').value).toBe('300');
    }
    expect(value).toEqual({ x: 5, y: 300, z: 250 });
  });

  it('retains an incomplete decimal draft until explicit keyboard commit', () => {
    const onEdit = row('Offset', { x: 0, y: 144, z: 0 });
    fireEvent.change(axis('Offset', 'y'), { target: { value: '-12,' } });
    expect(onEdit).not.toHaveBeenCalled();
    expect(axis('Offset', 'y').value).toBe('-12,');
    fireEvent.keyDown(axis('Offset', 'y'), { key: 'Enter' });
    expect(onEdit).toHaveBeenCalledExactlyOnceWith({ x: 0, y: -12, z: 0 });
  });

  it('applies schema bounds and step to axis dragging', () => {
    const onEdit = row('CartonSize', { x: 400, y: 300, z: 250 }, { ...schema.CartonSize, step: 5 });
    const label = screen.getByText('x');
    vi.spyOn(label, 'setPointerCapture').mockImplementation(() => {});
    vi.spyOn(label, 'releasePointerCapture').mockImplementation(() => {});
    fireEvent.pointerDown(label, { pointerId: 1, clientX: 0 });
    fireEvent.pointerMove(label, { pointerId: 1, clientX: 1 });
    expect(onEdit).toHaveBeenLastCalledWith({ x: 405, y: 300, z: 250 });
    fireEvent.pointerMove(label, { pointerId: 1, clientX: 1000 });
    expect(onEdit).toHaveBeenLastCalledWith({ x: 2000, y: 300, z: 250 });
    fireEvent.pointerMove(label, { pointerId: 1, clientX: -1000 });
    expect(onEdit).toHaveBeenLastCalledWith({ x: 10, y: 300, z: 250 });
    fireEvent.pointerUp(label, { pointerId: 1 });
    vi.restoreAllMocks();
  });

  it('uses the same default route for another component and retains the missing-vector behavior without a default', () => {
    const descriptor = loadSchemaFromSpec('PackPattern').ColumnStep;
    const onEdit = row('ColumnStep', undefined, descriptor);
    for (const name of ['x', 'y', 'z'] as const) {
      expect(axis('ColumnStep', name).value).toBe(String((descriptor.default as Record<string, number>)[name]));
      fireEvent.blur(axis('ColumnStep', name));
    }
    expect(onEdit).not.toHaveBeenCalled();
    expect(screen.getAllByRole('textbox')).toHaveLength(3);
    cleanup();
    for (const value of [undefined, null]) {
      row('MissingVector', value, { type: 'vector3' });
      expect(screen.getAllByRole('textbox')).toHaveLength(1);
      cleanup();
    }
  });

  it('renders the complete authorable section, keeps Capacity read-only and uses the standard nullable node picker', async () => {
    const f = makeInlineSlotFixture({ withManager: false });
    const data: Record<string, unknown> = { ...getSchemaDefaults('LoadStack'), MaxCount: 12 };
    expect(data).not.toHaveProperty('Capacity');
    f.node.userData.realvirtual = { LoadStack: data };
    const config = new RVLoadStack(f.node); config.MaxCount = 12;
    f.registry.register('LoadStack', f.nodePath, config);
    const carton = new Object3D(); carton.name = 'Carton'; f.node.add(carton);
    f.registry.registerNode('Axis/Carton', carton);
    // Structural pickers are editable only with an active asset document, and since
    // plan-2520 (32eb27569) a reference picker is disabled without an available edit target.
    const root = new Object3D(); root.add(f.node);
    Object.assign(f.viewer, { currentModelRoot: root });
    setActiveAssetContext({ viewer: f.viewer, doc: {} as never });
    setActiveEditTarget({ available: true } as EditTarget);
    persistCollapsed('rv-inspector-section-collapsed', `${f.nodePath}:LoadStack`, false);
    persistCollapsed('rv-inspector-collapsed', `${f.nodePath}:LoadStack`, false);
    persistCollapsed('rv-inspector-group-collapsed', 'LoadStack:Stack', false);
    const onFieldEdit = vi.fn();
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: {} });
    const show = (current: Record<string, unknown>) => <ComponentSection nodePath={f.nodePath} componentType="LoadStack" data={current}
      overriddenFields={new Set()} consumedOnly={false} viewer={f.viewer} signalStore={f.store}
      onFieldEdit={onFieldEdit} onFieldReset={vi.fn()} onResetComponent={vi.fn()} />;
    const { rerender } = render(show(data));
    await act(async () => { await import('../src/core/hmi/ReferencePickerRow'); });
    const picker = screen.getByRole('button', { name: 'CartonMesh: choose node' });
    await waitFor(() => expect(axis('CartonSize', 'x').value).toBe('400'));
    await waitFor(() => expect(screen.getByLabelText('Colors[0].Color').getAttribute('type')).toBe('color'));
    expect((await screen.findByLabelText('DefaultColor')).getAttribute('type')).toBe('color');
    const capacity = (await screen.findByText('Capacity')).closest('.rv-inspector-row') as HTMLElement;
    const stack = await screen.findByRole('button', { name: 'Stack', expanded: true });
    expect(getComputedStyle(capacity).display).not.toBe('none');
    fireEvent.click(stack);
    expect(document.querySelector<HTMLElement>('[data-field="Capacity"]')!.hidden).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Stack', expanded: false }));
    const expandedCapacity = (await screen.findByText('Capacity')).closest('.rv-inspector-row') as HTMLElement;
    expect(document.querySelector<HTMLElement>('[data-field="Capacity"]')!.hidden).toBe(false);
    expect(within(expandedCapacity).queryByRole('textbox')).toBeNull();
    expect(within(expandedCapacity).getByText('12')).toBeTruthy();
    expect(within(expandedCapacity).queryByRole('button', { name: /reset/i })).toBeNull();
    expect(onFieldEdit).not.toHaveBeenCalled();
    config.MaxCount = 8;
    rerender(show({ ...data, MaxCount: 8 }));
    expect(within(expandedCapacity).getByText('8')).toBeTruthy();
    expect(data).not.toHaveProperty('Capacity');
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole('option', { name: /^(?:Use )?Carton$/ }));
    const reference = {
      type: 'ComponentReference', path: 'Axis/Carton', componentType: '',
    };
    await waitFor(() => expect(execute).toHaveBeenLastCalledWith('editor.setField', expect.objectContaining({ fieldName: 'CartonMesh', valueJson: JSON.stringify(reference) }), expect.objectContaining({ origin: 'ui' })));
    expect(onFieldEdit).not.toHaveBeenCalled();
    rerender(show({ ...data, CartonMesh: reference }));
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Carton' }));
    await waitFor(() => expect(execute).toHaveBeenLastCalledWith('editor.setField', expect.objectContaining({ fieldName: 'CartonMesh', valueJson: 'null' }), expect.objectContaining({ origin: 'ui' })));
    expect(onFieldEdit).not.toHaveBeenCalled();
    expect(data.CartonMesh).toBeNull();
  });
});

type ArticleColor = { Key: string; Color: string };
const colorInput = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
function colorsList(initial: ArticleColor[], editable = true) {
  const onEdit = vi.fn();
  const Colors = fieldRendererRegistry.getRenderer('LoadStack', 'Colors')!;
  function List() {
    const [value, setValue] = useState(initial);
    return <Colors componentType="LoadStack" fieldName="Colors" nodePath="Pallet" value={value}
      viewer={null} signalStore={null} onEdit={editable ? next => {
        onEdit(next); setValue(next as ArticleColor[]);
      } : undefined} />;
  }
  render(<List />);
  return onEdit;
}

describe('LoadStack colors (plan-2477 9.3c)', () => {
  it('preserves existing key and color drafts when appending a row', async () => {
    const initial = [{ Key: 'A', Color: '#123456' }];
    const onEdit = colorsList(initial);
    const add = await screen.findByTestId('struct-add');
    const key = colorInput('Colors[0].Key');
    const hex = colorInput('Colors[0].Color hex');
    fireEvent.change(key, { target: { value: 'Pending' } });
    fireEvent.change(hex, { target: { value: '#abcdef' } });
    fireEvent.click(add);
    expect(onEdit).toHaveBeenCalledExactlyOnceWith([...initial, { Key: '', Color: '#b5895a' }]);
    expect(colorInput('Colors[0].Key')).toBe(key);
    expect(colorInput('Colors[0].Color hex')).toBe(hex);
    expect(key.value).toBe('Pending');
    expect(hex.value).toBe('#ABCDEF');
    expect(screen.queryByText(/Pending drafts were discarded/)).toBeNull();
    fireEvent.keyDown(key, { key: 'Enter' });
    fireEvent.keyDown(hex, { key: 'Enter' });
    expect(onEdit).toHaveBeenLastCalledWith([{ Key: 'Pending', Color: '#ABCDEF' }, { Key: '', Color: '#b5895a' }]);
    fireEvent.click(add);
    expect(onEdit.mock.lastCall![0]).toHaveLength(3);
    expect(initial).toEqual([{ Key: 'A', Color: '#123456' }]);
  });

  it('authors an empty list, commits one color choice, edits hex, reorders and removes without mutating stored rows', async () => {
    const initial: ArticleColor[] = [];
    const onEdit = colorsList(initial);
    const add = await screen.findByTestId('struct-add');
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.click(add);
    expect(onEdit).toHaveBeenLastCalledWith([{ Key: '', Color: '#b5895a' }]);
    const key = colorInput('Colors[0].Key');
    fireEvent.change(key, { target: { value: 'A' } });
    fireEvent.blur(key);
    onEdit.mockClear();
    const picker = colorInput('Colors[0].Color');
    expect(picker.type).toBe('color');
    expect(colorInput('Colors[0].Color hex').value).toBe('#B5895A');
    fireEvent.input(picker, { target: { value: '#123456' } });
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.change(picker, { target: { value: '#123456' } });
    expect(onEdit).toHaveBeenCalledExactlyOnceWith([{ Key: 'A', Color: '#123456' }]);
    onEdit.mockClear();
    const hex = colorInput('Colors[0].Color hex');
    fireEvent.change(hex, { target: { value: '#abcdef' } });
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.keyDown(hex, { key: 'Enter' });
    fireEvent.blur(hex);
    expect(onEdit).toHaveBeenCalledExactlyOnceWith([{ Key: 'A', Color: '#ABCDEF' }]);
    onEdit.mockClear();
    fireEvent.change(hex, { target: { value: '#bad' } });
    expect(hex.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toContain('#RRGGBB');
    fireEvent.blur(hex);
    expect(onEdit).not.toHaveBeenCalled();
    expect(hex.value).toBe('#ABCDEF');
    fireEvent.click(add);
    const secondKey = colorInput('Colors[1].Key');
    fireEvent.change(secondKey, { target: { value: 'B' } });
    fireEvent.blur(secondKey);
    // A structural change discards the old index's pending color draft.
    fireEvent.change(colorInput('Colors[0].Color hex'), { target: { value: '#654321' } });
    fireEvent.click(screen.getByRole('button', { name: 'move Colors entry 1 down' }));
    expect(onEdit).toHaveBeenLastCalledWith([{ Key: 'B', Color: '#b5895a' }, { Key: 'A', Color: '#ABCDEF' }]);
    expect(colorInput('Colors[0].Color hex').value).toBe('#B5895A');
    fireEvent.click(screen.getByRole('button', { name: 'move Colors entry 2 up' }));
    expect(onEdit).toHaveBeenLastCalledWith([{ Key: 'A', Color: '#ABCDEF' }, { Key: 'B', Color: '#b5895a' }]);
    fireEvent.click(screen.getByRole('button', { name: 'remove Colors entry 1' }));
    expect(onEdit).toHaveBeenLastCalledWith([{ Key: 'B', Color: '#b5895a' }]);
    expect(initial).toEqual([]);
  });

  it('takes the 32-row ceiling from the schema for adding and duplicating, then allows removal and addition again', async () => {
    const initial = Array.from({ length: 31 }, (_, i) => ({ Key: `SKU${i}`, Color: '#123456' }));
    const onEdit = colorsList(initial);
    await screen.findByTestId('struct-add');
    const add = () => screen.getByTestId('struct-add');
    expect(getRawOdtDef('LoadStack')?.properties?.Colors.maxItems).toBe(32);
    expect(add().hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByTestId('struct-duplicate-0'));
    expect(onEdit.mock.lastCall![0]).toHaveLength(32);
    expect(add().hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId('struct-duplicate-0').hasAttribute('disabled')).toBe(true);
    onEdit.mockClear();
    fireEvent.click(add());
    fireEvent.click(screen.getByTestId('struct-duplicate-0'));
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('struct-remove-0'));
    expect(add().hasAttribute('disabled')).toBe(false);
    fireEvent.click(add());
    expect(onEdit.mock.lastCall![0]).toHaveLength(32);
    expect(add().hasAttribute('disabled')).toBe(true);
    expect(initial).toHaveLength(31);
  });

  it.each([undefined, null, '#b5895a'])('keeps the DefaultColor picker for %s and commits a valid keyboard hex edit once', async value => {
    const onEdit = row('DefaultColor', value);
    expect(schema.DefaultColor).toMatchObject({ type: 'string', format: 'hex-color' });
    expect((await screen.findByLabelText('DefaultColor')).getAttribute('type')).toBe('color');
    const hex = colorInput('DefaultColor hex');
    expect(hex.value).toBe('#B5895A');
    fireEvent.blur(hex);
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.change(hex, { target: { value: '#fedcba' } });
    fireEvent.keyDown(hex, { key: 'Enter' });
    fireEvent.blur(hex);
    expect(onEdit).toHaveBeenCalledExactlyOnceWith('#FEDCBA');
  });

  it('uses the same declared color control for other fields and preserves an invalid stored value until replaced', async () => {
    const onEdit = row('OtherHex', 'invalid', { type: 'string', format: 'hex-color' });
    await screen.findByLabelText('OtherHex');
    const hex = colorInput('OtherHex hex');
    expect(hex.value).toBe('INVALID');
    expect(hex.getAttribute('aria-invalid')).toBe('true');
    fireEvent.blur(hex);
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.change(colorInput('OtherHex'), { target: { value: '#112233' } });
    expect(onEdit).toHaveBeenCalledExactlyOnceWith('#112233');
  });

  it('keeps list mutations and color editing unavailable without the row commit callback', async () => {
    const onEdit = colorsList([{ Key: 'A', Color: '#123456' }], false);
    const add = await screen.findByTestId('struct-add');
    expect(add.hasAttribute('disabled')).toBe(true);
    for (const button of screen.getAllByRole('button')) {
      expect(button.hasAttribute('disabled')).toBe(true);
      fireEvent.click(button);
    }
    expect(screen.queryByLabelText('Colors[0].Color')).toBeNull();
    expect(onEdit).not.toHaveBeenCalled();
  });
});


describe('LoadStack paths (plan-2477 9.3b)', () => {
  it.each(['CountPath', 'ItemsPath', 'KeyPath'])('%s validates drafts before writing and immediately reapplies valid edits', async fieldName => {
    const config = new RVLoadStack(new Object3D());
    const changed = vi.fn();
    const off = config.subscribeChanges(changed);
    const onEdit = vi.fn();
    const Editor = fieldRendererRegistry.getRenderer('LoadStack', fieldName)!;
    expect(Editor).toBe(fieldRendererRegistry.getRenderer('MUDataWriter', 'Field'));
    function Path() {
      const [value, setValue] = useState(config[fieldName as 'CountPath']);
      return <Editor componentType="LoadStack" fieldName={fieldName} nodePath="Pallet" value={value}
        viewer={null} signalStore={null} onEdit={next => {
          onEdit(next);
          config[fieldName as 'CountPath'] = next as string;
          config.reapplyConfig(fieldName);
          setValue(next as string);
        }} />;
    }
    render(<Path />);
    const input = await screen.findByRole('textbox', { name: fieldName }) as HTMLInputElement;
    for (const invalid of ['order..qty', 'items[-1].sku', '__proto__.qty', ' ']) {
      fireEvent.change(input, { target: { value: invalid } });
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(screen.getByRole('alert').textContent).toBeTruthy();
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.blur(input);
      expect(onEdit).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
    }
    fireEvent.change(input, { target: { value: 'order.lines[0].quantity' } });
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onEdit).toHaveBeenCalledExactlyOnceWith('order.lines[0].quantity');
    expect(config[fieldName as 'CountPath']).toBe('order.lines[0].quantity');
    expect(changed).toHaveBeenLastCalledWith(fieldName);
    onEdit.mockClear(); changed.mockClear();
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    if (fieldName === 'ItemsPath') {
      expect(onEdit).toHaveBeenCalledExactlyOnceWith('');
      expect(config.ItemsPath).toBe('');
      expect(changed).toHaveBeenCalledExactlyOnceWith(fieldName);
    } else {
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(onEdit).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(config[fieldName as 'CountPath']).toBe('order.lines[0].quantity');
    }
    off(); config.dispose();
  });

  it.each([undefined, null])('keeps the registered path control for %s without writing on mount', async value => {
    const Editor = fieldRendererRegistry.getRenderer('LoadStack', 'CountPath')!;
    const onEdit = vi.fn();
    render(<Editor componentType="LoadStack" fieldName="CountPath" nodePath="Pallet" value={value}
      viewer={null} signalStore={null} onEdit={onEdit} />);
    const input = await screen.findByRole('textbox', { name: 'CountPath' });
    fireEvent.blur(input);
    expect(onEdit).not.toHaveBeenCalled();
  });
});
