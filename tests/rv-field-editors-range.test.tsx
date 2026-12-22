// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-502 §9.7 — `NumberEditor` with optional `min`/`max`: a typed value is
 * clamped on commit (blur/Enter), in-range typing still commits live, the range
 * hint is shown; without the props the editor behaves exactly as before.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { NumberEditor, Vector3Editor, clampToRange, formatRangeHint } from '../src/core/hmi/rv-field-editors';
import { clampNumber } from '../src/plugins/layout-planner/PlannerToolbarButtons';
import { registerComponentSchema, getRegisteredSchema, loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { fieldRejection } from '../src/core/hmi/component-commands';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { FieldRow } from '../src/core/hmi/rv-field-row';
import { getFieldUnit } from '../src/core/hmi/rv-inspector-helpers';
import { warmInspectorRuleModules } from './helpers/inspector-rule-setup';

afterEach(() => {
  cleanup();
});

function input(name?: RegExp): HTMLInputElement {
  // plan-510: a text input with inputMode="decimal", not type="number".
  return screen.getByRole('textbox', name ? { name } : undefined) as HTMLInputElement;
}

describe('NumberEditor min/max (plan-502 F8)', () => {
  it.each([undefined, null, 0])('shows Unlimited for %s and commits its explicit reset through the standard number editor', async value => {
    await ensureUiMeta();
    const descriptor = loadSchemaFromSpec('RobotIK').JogSpeed, onEdit = vi.fn();
    const props = { fieldName: 'JogSpeed', descriptor, status: 'consumed' as const, isOverridden: false,
      viewer: null, signalStore: null, unit: '%', onEdit, onReset: vi.fn() };
    const view = render(<FieldRow {...props} value={value} />);
    expect(input().placeholder).toBe('Unlimited'); expect(input().value).toBe('');
    fireEvent.change(input(), { target: { value: '25' } });
    expect(onEdit).toHaveBeenCalledExactlyOnceWith(25);
    view.rerender(<FieldRow {...props} value={25} />); onEdit.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Set JogSpeed to Unlimited' }));
    expect(onEdit).toHaveBeenCalledExactlyOnceWith(0);
  });
  it.each([
    ['Station', 'ProcessingTime', 0, false], ['Station', 'MaxCapacity', 1, true],
    ['Storage', 'AutoReleaseDelay', 0, false], ['Storage', 'MaxCapacity', 1, true],
  ] as const)('uses the standard bounded editor for %s.%s', async (type, field, minimum, integer) => {
    await import('../src/plugins/des/material-flow');
    const descriptor = getRegisteredSchema(type)![field];
    const onEdit = vi.fn();
    render(<FieldRow fieldName={field} value={3} descriptor={descriptor}
      status="consumed" isOverridden={false} viewer={null} signalStore={null}
      unit={getFieldUnit(type, field)} validate={value => fieldRejection(type, field, value, { [field]: 3 })}
      onEdit={onEdit} onReset={() => {}} />);
    expect(input().min).toBe(String(minimum));
    if (!integer) expect(screen.getByText('s')).toBeTruthy();
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.change(input(), { target: { value: '-1' } });
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(onEdit).toHaveBeenCalledExactlyOnceWith(minimum);
    if (integer) {
      onEdit.mockClear();
      fireEvent.change(input(), { target: { value: '3.5' } });
      fireEvent.keyDown(input(), { key: 'Enter' });
      expect(onEdit).not.toHaveBeenCalled();
      expect(screen.getByRole('alert').textContent).toBe('Expected an integer');
    }
  });

  it.each([
    ['MaxScans', 1000000], ['ScanTime', 1000],
  ] as const)('enforces PLCTest %s schema bounds at the input', (field, maximum) => {
    const descriptor = loadSchemaFromSpec('PLCTest')[field];
    expect(descriptor).toMatchObject({ min: 1, max: maximum });
    const onChange = vi.fn();
    render(<NumberEditor value={10} onChange={onChange} min={descriptor.min} max={descriptor.max} />);
    for (const [draft, clamped] of [[0, 1], [maximum + 1, maximum]]) {
      onChange.mockClear();
      fireEvent.change(input(), { target: { value: String(draft) } });
      expect(onChange).not.toHaveBeenCalled();
      fireEvent.blur(input());
      expect(onChange).toHaveBeenCalledExactlyOnceWith(clamped);
      expect(input().value).toBe(String(clamped));
    }
    for (const boundary of [1, maximum]) {
      onChange.mockClear();
      fireEvent.change(input(), { target: { value: String(boundary) } });
      expect(onChange).toHaveBeenCalledExactlyOnceWith(boundary);
    }
  });

  it.each(['PLCOutputText', 'PLCInputText'])('%s.MaxLength uses the standard schema-bounded integer editor even when absent', async (componentType) => {
    // The section needs the lazy rule adapters to read the sentinel from UI metadata.
    await Promise.all([ensureUiMeta(), warmInspectorRuleModules()]);
    // plan-2793: PLC signal sections also show Comment, Unit and Format text fields; pick the MaxLength input by name.
    const maxLength = () => input(/max\s?length/i);
    const onFieldEdit = vi.fn();
    const data = { Name: 'Recipe', Status: { Value: '0042' } };
    render(<ComponentSection
      viewer={null} signalStore={null} nodePath="PLC/Recipe" componentType={componentType}
      data={data} overriddenFields={new Set()} consumedOnly
      onFieldEdit={onFieldEdit} onFieldReset={() => {}} onResetComponent={() => {}}
    />);
    // The consumed-only section has no group root; the hydrated sentinel placeholder is the readiness signal.
    await waitFor(() => expect(maxLength().placeholder).toBe('off'));
    expect(screen.getByText('Max length')).toBeTruthy();
    expect(screen.getByTestId('rv-number-range').textContent).toBe('0…4096');
    expect(maxLength().value).toBe('');
    expect(maxLength().placeholder).toBe('off');
    expect(maxLength().min).toBe('0');
    expect(maxLength().max).toBe('4096');
    expect(data).not.toHaveProperty('MaxLength');
    fireEvent.change(maxLength(), { target: { value: '5000' } });
    expect(onFieldEdit).not.toHaveBeenCalled();
    fireEvent.keyDown(maxLength(), { key: 'Enter' });
    expect(onFieldEdit).toHaveBeenLastCalledWith('MaxLength', 4096);
    expect(maxLength().value).toBe('4096');
    onFieldEdit.mockClear();
    fireEvent.change(maxLength(), { target: { value: '3.5' } });
    fireEvent.keyDown(maxLength(), { key: 'Enter' });
    expect(onFieldEdit).not.toHaveBeenCalled();
    expect((await screen.findByText('Expected an integer')).textContent).toBe('Expected an integer');
  });

  it('FollowPosition tolerance refuses non-positive drafts until visibly clamped on commit', () => {
    const descriptor = loadSchemaFromSpec('Drive_FollowPosition').PositionTolerance;
    expect(descriptor.min).toBe(Number.MIN_VALUE);
    const onChange = vi.fn();
    render(<NumberEditor value={0.5} onChange={onChange} min={descriptor.min} unit="mm" />);
    expect(screen.getByTestId('rv-number-range').textContent).toBe('> 0');
    for (const value of ['0', '-0.5']) {
      onChange.mockClear();
      fireEvent.change(input(), { target: { value } });
      expect(onChange).not.toHaveBeenCalled();
      fireEvent.keyDown(input(), { key: 'Enter' });
      expect(onChange).toHaveBeenLastCalledWith(Number.MIN_VALUE);
      expect(Number(input().value)).toBeGreaterThan(0);
    }
    onChange.mockClear();
    fireEvent.change(input(), { target: { value: '0.25' } });
    expect(onChange).toHaveBeenLastCalledWith(0.25);
  });

  it('clamps an out-of-range value on blur and on Enter', () => {
    const onChange = vi.fn();
    render(<NumberEditor value={0.7} onChange={onChange} min={0.5} max={1} />);
    fireEvent.change(input(), { target: { value: '3' } });
    // Out of range: no live commit while typing.
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.blur(input());
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(1);
    expect(input().value).toBe('1');

    fireEvent.change(input(), { target: { value: '0.1' } });
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith(0.5);
  });

  it('in-range typing commits live (keyboard parity with drag)', () => {
    const onChange = vi.fn();
    render(<NumberEditor value={0.7} onChange={onChange} min={0.5} max={1} />);
    fireEvent.change(input(), { target: { value: '0.95' } });
    expect(onChange).toHaveBeenCalledWith(0.95);
  });

  it('keeps external updates after a focused live draft is acknowledged', () => {
    const onChange = vi.fn();
    const { rerender } = render(<NumberEditor value={10} onChange={onChange} liveCommit />);
    fireEvent.focus(input());
    fireEvent.change(input(), { target: { value: '15' } });
    expect(onChange).toHaveBeenCalledExactlyOnceWith(15);

    rerender(<NumberEditor value={15} onChange={onChange} liveCommit />);
    rerender(<NumberEditor value={22} onChange={onChange} liveCommit />);
    expect(input().value).toBe('22');
    fireEvent.blur(input());
    expect(input().value).toBe('22');
    expect(onChange).toHaveBeenCalledExactlyOnceWith(15);
  });

  it('shows the range hint and passes the bounds to the input', () => {
    render(<NumberEditor value={0.7} onChange={() => {}} min={0.5} max={1} unit="m" />);
    expect(screen.getByTestId('rv-number-range').textContent).toBe('0.5…1');
    expect(input().min).toBe('0.5');
    expect(input().max).toBe('1');
  });

  it('without min/max: unchanged — any value commits, no hint', () => {
    const onChange = vi.fn();
    render(<NumberEditor value={1} onChange={onChange} />);
    expect(screen.queryByTestId('rv-number-range')).toBeNull();
    fireEvent.change(input(), { target: { value: '12345' } });
    expect(onChange).toHaveBeenLastCalledWith(12345);
    fireEvent.change(input(), { target: { value: '-7' } });
    fireEvent.blur(input());
    expect(onChange).toHaveBeenLastCalledWith(-7);
  });

  it('disabled: typing does not commit', () => {
    const onChange = vi.fn();
    render(<NumberEditor value={1} onChange={onChange} disabled />);
    expect(input().disabled).toBe(true);
  });

  it('helpers: clampToRange and formatRangeHint', () => {
    expect(clampToRange(3, 0.5, 1)).toBe(1);
    expect(clampToRange(0, 0.5, 1)).toBe(0.5);
    expect(clampToRange(0.7, 0.5, 1)).toBe(0.7);
    expect(clampToRange(-5)).toBe(-5);
    expect(clampToRange(-5, 0)).toBe(0);
    expect(formatRangeHint(0.5, 1)).toBe('0.5…1');
    expect(formatRangeHint(0)).toBe('≥ 0');
    // Number.MIN_VALUE (5e-324) is the schema's "strictly positive" — never shown raw.
    expect(formatRangeHint(Number.MIN_VALUE)).toBe('> 0');
    expect(formatRangeHint(Number.MIN_VALUE, 10)).toBe('> 0, ≤ 10');
    expect(formatRangeHint(undefined, 10)).toBe('≤ 10');
    expect(formatRangeHint()).toBe('');
  });
});

// ── plan-510 §9.8 — comma input, error state, lossless drafts ─────────────

describe('NumberEditor decimal input (plan-510)', () => {
  beforeEach(() => {
    // Synthetic pointer events carry no real pointer — capture would throw.
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    vi.spyOn(Element.prototype, 'releasePointerCapture').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('is a text input with inputmode="decimal"', () => {
    render(<NumberEditor value={1} onChange={() => {}} />);
    expect(input().type).toBe('text');
    expect(input().getAttribute('inputmode')).toBe('decimal');
  });

  it('"9,81" commits 9.81 on blur (regression: parseFloat gave 9) and shows a dot afterwards', () => {
    const onChange = vi.fn();
    const { rerender } = render(<NumberEditor value={1} onChange={onChange} />);
    fireEvent.change(input(), { target: { value: '9,81' } });
    fireEvent.blur(input());
    expect(onChange).toHaveBeenLastCalledWith(9.81);
    expect(onChange).not.toHaveBeenCalledWith(9);
    rerender(<NumberEditor value={9.81} onChange={onChange} />);
    fireEvent.blur(input());
    expect(input().value).toBe('9.81');
  });

  it('"9,81" commits 9.81 on Enter', () => {
    const onChange = vi.fn();
    render(<NumberEditor value={1} onChange={onChange} />);
    fireEvent.change(input(), { target: { value: '9,81' } });
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith(9.81);
  });

  it('a drag after comma input starts from 9.81, not 9', () => {
    const onChange = vi.fn();
    render(<NumberEditor value={1} onChange={onChange} ariaLabel="g" />);
    fireEvent.change(input(), { target: { value: '9,81' } });
    const handle = screen.getByLabelText('g drag handle');
    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 110, pointerId: 1 });
    fireEvent.pointerUp(handle, { clientX: 110, pointerId: 1 });
    expect(onChange).toHaveBeenCalledWith(19.81);
    expect(onChange).not.toHaveBeenCalledWith(19);
  });

  it('"1.000,5" puts the field into its error state; blur restores the last valid value', () => {
    const onChange = vi.fn();
    render(<NumberEditor value={2} onChange={onChange} />);
    fireEvent.change(input(), { target: { value: '1.000,5' } });
    expect(input().getAttribute('aria-invalid')).toBe('true');
    fireEvent.blur(input());
    expect(onChange).not.toHaveBeenCalled();
    expect(input().value).toBe('2');
    expect(input().getAttribute('aria-invalid')).not.toBe('true');
  });

  it('an external 1e-7 seeds a parseable draft; an unchanged blur commits nothing', () => {
    const onChange = vi.fn();
    render(<NumberEditor value={1e-7} onChange={onChange} />);
    expect(input().value).toBe('1e-7');
    fireEvent.blur(input());
    expect(onChange).not.toHaveBeenCalled();
  });

  it('15 significant digits: mount, external re-sync and an unchanged blur fire no onChange', () => {
    const onChange = vi.fn();
    const { rerender } = render(<NumberEditor value={1.23456789012345} onChange={onChange} />);
    rerender(<NumberEditor value={2.23456789012345} onChange={onChange} />);
    expect(input().value).toBe('2.23456789012345');
    fireEvent.blur(input());
    expect(onChange).not.toHaveBeenCalled();
  });
});

/** Focus alone must never turn an external update into a stale write. */
describe.each([true, false])('NumberEditor external updates (liveCommit=%s)', (liveCommit) => {
  it('follows external values while focused and untouched, without committing on blur', () => {
    const onChange = vi.fn();
    const { rerender } = render(<NumberEditor value={10} onChange={onChange} liveCommit={liveCommit} />);
    fireEvent.focus(input());
    rerender(<NumberEditor value={22} onChange={onChange} liveCommit={liveCommit} />);
    expect(input().value).toBe('22');
    fireEvent.blur(input());
    expect(input().value).toBe('22');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('preserves a user-edited draft across an external update and commits it on blur', () => {
    const onChange = vi.fn();
    const { rerender } = render(<NumberEditor value={10} onChange={onChange} liveCommit={liveCommit} />);
    fireEvent.focus(input());
    fireEvent.change(input(), { target: { value: '15' } });
    onChange.mockClear();
    rerender(<NumberEditor value={22} onChange={onChange} liveCommit={liveCommit} />);
    expect(input().value).toBe('15');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.blur(input());
    expect(onChange).toHaveBeenCalledExactlyOnceWith(15);
    fireEvent.blur(input());
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe('Vector3Editor decimal input (plan-510)', () => {
  function axis(a: 'x' | 'y' | 'z'): HTMLInputElement {
    return screen.getByLabelText(`${a} value`) as HTMLInputElement;
  }

  it('text inputs with inputmode="decimal"; "0,5" commits 0.5', () => {
    const onChange = vi.fn();
    render(<Vector3Editor value={{ x: 1, y: 2, z: 3 }} onChange={onChange} />);
    expect(axis('x').type).toBe('text');
    expect(axis('x').getAttribute('inputmode')).toBe('decimal');
    fireEvent.change(axis('y'), { target: { value: '0,5' } });
    fireEvent.blur(axis('y'));
    expect(onChange).toHaveBeenLastCalledWith({ x: 1, y: 0.5, z: 3 });
  });

  it('15 significant digits: mount, re-sync and unchanged blur fire no onChange', () => {
    const onChange = vi.fn();
    const v = { x: 1.23456789012345, y: 0, z: 0 };
    const { rerender } = render(<Vector3Editor value={v} onChange={onChange} />);
    rerender(<Vector3Editor value={{ ...v, x: 2.23456789012345 }} onChange={onChange} />);
    expect(axis('x').value).toBe('2.23456789012345');
    fireEvent.blur(axis('x'));
    fireEvent.blur(axis('y'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('an invalid draft is flagged and discarded on blur', () => {
    const onChange = vi.fn();
    render(<Vector3Editor value={{ x: 1, y: 2, z: 3 }} onChange={onChange} />);
    fireEvent.change(axis('z'), { target: { value: '1.000,5' } });
    expect(axis('z').getAttribute('aria-invalid')).toBe('true');
    fireEvent.blur(axis('z'));
    expect(onChange).not.toHaveBeenCalled();
    expect(axis('z').value).toBe('3');
  });
});

describe('Layout planner number fields (plan-510)', () => {
  it('clampNumber accepts a comma: "9,81" is 9.81', () => {
    expect(clampNumber('9,81', 0, 100)).toBe(9.81);
    expect(clampNumber('250', 0, 100)).toBe(100);
    expect(clampNumber('', 0, 100)).toBeNull();
    expect(clampNumber('1.000,5', 0, 10000)).toBeNull();
  });
});

describe('Inspector schema refusal text matches commands (plan-2407)', () => {
  it.each([
    [{ integer: true }, 1.5], [{ min: 2 }, 1],
    [{ exclusiveMin: 0 }, 0], [{ options: [1, 2] }, 3],
  ] as const)('uses the command refusal for %j', async (constraints, value) => {
    const type = 'InspectorRefusalFixture';
    registerComponentSchema(type, { Value: { type: 'number', ...constraints } });
    await ensureUiMeta();
    render(<ComponentSection nodePath="Part" componentType={type} data={{ Value: value }}
      overriddenFields={new Set()} consumedOnly viewer={null} signalStore={null}
      onFieldEdit={vi.fn()} onFieldReset={vi.fn()} onResetComponent={vi.fn()} />);
    const expected = fieldRejection(type, 'Value', value, { Value: value });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(expected));
  });
});

describe('plan-2645 signed carriage ratio editor', () => {
  it('uses the schema bounds, commits negative drafts and blocks an out-of-range live write', () => {
    const descriptor = loadSchemaFromSpec('IKPath').CarriageFollowRatio, onChange = vi.fn();
    render(<NumberEditor value={0.6} onChange={onChange} min={descriptor.min} max={descriptor.max} />);
    expect(screen.getByTestId('rv-number-range').textContent).toBe('-1…1');
    fireEvent.change(input(), { target: { value: '-0.5' } });
    expect(onChange).toHaveBeenLastCalledWith(-0.5);
    onChange.mockClear();
    fireEvent.change(input(), { target: { value: '-2' } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith(-1);
  });
});
