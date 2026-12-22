// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '../src/core/engine/rv-drive';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { registerUiMeta } from '../src/core/engine/rv-ui-meta';
import { ComponentSection, loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { makeEffectiveReader } from '../src/core/hmi/rv-field-visibility';
import { makeInlineSlotFixture } from './_inline-slot-fixture';
import { prepareInspectorRules, releaseInspectorDraft, setupInspectorRuleClock, warmInspectorRuleModules } from './helpers/inspector-rule-setup';

const loading = vi.hoisted(() => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  return { gate, release, started, entered };
});
vi.mock('../src/core/engine/rv-ui-meta', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/engine/rv-ui-meta')>();
  return { ...actual, ensureUiMeta: async () => { loading.entered(); await loading.gate; await actual.ensureUiMeta(); } };
});
// Fetch chunks and metadata bytes before the test clock without releasing the hydration gate.
await Promise.all([warmInspectorRuleModules(), import('../schema/v1/rv-odt.ui.json')]);
setupInspectorRuleClock();

async function hydrateGroups() {
  // Gate release completes the shared metadata/group loader before the next mount or assertion.
  await act(async () => { loading.release(); await loadFieldGroups(); });
}

const type = 'VisibilityFixture';
registerComponentSchema(type, {
  Enabled: { type: 'boolean', default: false },
  Value: { type: 'number', min: 0, integer: true },
});
registerUiMeta(type, { fields: { Value: { group: 'Conditional', visibleWhen: { field: 'Enabled', eq: true } } } });
const props = {
  nodePath: 'Part', componentType: type, overriddenFields: new Set<string>(), consumedOnly: true,
  viewer: null, signalStore: null, onFieldEdit: vi.fn(), onFieldReset: vi.fn(), onResetComponent: vi.fn(),
};
const row = () => document.querySelector('[data-field="Value"]');

describe('inspector visibleWhen', () => {
  it('hydrates from flat rows, follows controlling edits and composes both gates', async () => {
    const view = render(<ComponentSection {...props} data={{ Enabled: false, Value: 2 }} />);
    expect(row()).not.toBeNull();
    view.rerender(<ComponentSection {...props} data={{ Enabled: false, Value: 2 }} isFieldVisible={() => false} />);
    expect(row()).toBeNull();
    fieldRendererRegistry.registerVisibility(type, field => field !== 'Value');
    view.rerender(<ComponentSection {...props} data={{ Enabled: false, Value: 2 }} />);
    expect(row()).toBeNull();
    fieldRendererRegistry.registerVisibility(type, () => true);
    view.rerender(<ComponentSection {...props} data={{ Enabled: false, Value: 2 }} />);
    expect(row()).not.toBeNull();
    // Loader entry acknowledges the mounted section's adapter before releasing metadata.
    await prepareInspectorRules(loading.started);
    await hydrateGroups();
    expect(row()).toBeNull();
    expect(document.querySelector('[data-testid="rv-field-group-Conditional"]')).toBeNull();
    view.rerender(<ComponentSection {...props} data={{ Enabled: true, Value: 2 }} />);
    // The controlling-data rerender synchronously commits visibleWhen.
    expect(row()).not.toBeNull();
    view.rerender(<ComponentSection {...props} data={{ Enabled: true, Value: 2 }} isFieldVisible={() => false} />);
    expect(row()).toBeNull();
    fieldRendererRegistry.registerVisibility(type, field => field !== 'Value');
    view.rerender(<ComponentSection {...props} data={{ Enabled: true, Value: 2 }} isFieldVisible={() => true} />);
    expect(row()).toBeNull();
    fieldRendererRegistry.registerVisibility(type, () => true);
  });

  it.each([-1, 1.5])('keeps invalid stored values visible: %s', async Value => {
    await hydrateGroups();
    render(<ComponentSection {...props} data={{ Enabled: false, Value }} isFieldVisible={() => false} />);
    // The mount reads the completed group loader and retains the invalid stored value.
    expect(row()).not.toBeNull();
  });

  it('resolves own values, registered defaults, schema defaults and missing values without writes', () => {
    fieldRendererRegistry.registerDefaults(type, () => ({ Enabled: true }));
    const data = { Enabled: null };
    expect(makeEffectiveReader(type, data)('Enabled')).toBe(true);
    expect(makeEffectiveReader(type, { Enabled: false })('Enabled')).toBe(false);
    expect(makeEffectiveReader(type, {})('Unknown')).toBeUndefined();
    expect(data).toEqual({ Enabled: null });
    registerComponentSchema('VisibilityDefaults', { Mode: { type: 'string', default: 'Auto' } });
    expect(makeEffectiveReader('VisibilityDefaults', { Mode: null })('Mode')).toBe('Auto');
  });

  it('retains a bound slot while hiding its unbound sibling', async () => {
    await hydrateGroups();
    registerUiMeta('Drive_Simple', { fields: {
      Forward: { visibleWhen: { field: 'Missing', eq: true } },
      Backward: { visibleWhen: { field: 'Missing', eq: true } },
    } });
    const f = makeInlineSlotFixture();
    try {
      render(<ComponentSection {...props} componentType="Drive_Simple" nodePath={f.nodePath}
        data={f.node.userData.realvirtual.Drive_Simple} viewer={f.viewer} signalStore={f.store} />);
      // The hydrated mount commits visibility using the fixture's existing binding.
      expect(document.querySelector('[data-field="Forward"]')).not.toBeNull();
      expect(document.querySelector('[data-field="Backward"]')).toBeNull();
    } finally { cleanup(); f.mgr.dispose(); }
  });
});

describe('Drive limit rows', () => {
  const limitFields = ['LowerLimit', 'UpperLimit', 'JumpToLowerLimitOnUpperLimit'];
  const limitRow = (field: string) => document.querySelector(`[data-field="${field}"]`);
  const numberInput = (field: string) => screen.getByRole('textbox', { name: field }) as HTMLInputElement;

  it.each(['Drive', 'Drive_2'])('reveals display-only defaults and stores only explicit edits without reselecting %s', async componentType => {
    await hydrateGroups();
    const doc: { drive: Record<string, unknown> } = { drive: { UseLimits: false } };
    const onFieldEdit = vi.fn();
    function Inspector() {
      const [data, setData] = useState(doc.drive);
      return <ComponentSection {...props} componentType={componentType} data={data}
        onFieldEdit={(field, value) => {
          onFieldEdit(field, value);
          // Match the inspector write path: replace component data and notify its consumer.
          doc.drive = { ...doc.drive, [field]: value };
          setData(doc.drive);
        }} />;
    }
    render(<Inspector />);
    // Adapter completion installs the section's Enter/blur draft-release listeners.
    await prepareInspectorRules(loading.started);
    // The hydrated mount commits the disabled limit gate.
    for (const field of limitFields) expect(limitRow(field)).toBeNull();
    expect(doc.drive).toEqual({ UseLimits: false });
    expect(onFieldEdit).not.toHaveBeenCalled();

    const toggle = screen.getByRole('checkbox', { name: 'UseLimits' });
    fireEvent.click(toggle);
    // The checkbox handler's parent-state update commits the default limit rows.
    expect(numberInput('LowerLimit').value).toBe('-180');
    expect(numberInput('UpperLimit').value).toBe('180');
    expect((screen.getByRole('checkbox', { name: 'JumpToLowerLimitOnUpperLimit' }) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByRole('checkbox', { name: 'UseLimits' })).toBe(toggle);
    expect(doc.drive).toEqual({ UseLimits: true });
    expect(onFieldEdit).toHaveBeenCalledExactlyOnceWith('UseLimits', true);
    for (const field of ['LowerLimit', 'UpperLimit']) {
      fireEvent.focus(numberInput(field));
      fireEvent.blur(numberInput(field));
    }
    expect(doc.drive).toEqual({ UseLimits: true });

    fireEvent.change(numberInput('LowerLimit'), { target: { value: '-52.5' } });
    fireEvent.keyDown(numberInput('LowerLimit'), { key: 'Enter' });
    // Enter's zero-delay release clears the committed draft before the limit gate changes.
    await releaseInspectorDraft();
    // Enter commits through the synchronous onFieldEdit callback into the document.
    expect(doc.drive).toEqual({ UseLimits: true, LowerLimit: -52.5 });
    expect(onFieldEdit).toHaveBeenLastCalledWith('LowerLimit', -52.5);
    fireEvent.click(toggle);
    // The second checkbox commit hides the limit rows.
    for (const field of limitFields) expect(limitRow(field)).toBeNull();
    expect(doc.drive).toEqual({ UseLimits: false, LowerLimit: -52.5 });
  });

  it('preserves stored fractional and zero limits', async () => {
    await hydrateGroups();
    const data = { UseLimits: true, LowerLimit: -52.5, UpperLimit: 0 };
    const onFieldEdit = vi.fn();
    render(<ComponentSection {...props} componentType="Drive" data={data} onFieldEdit={onFieldEdit} />);
    // The hydrated mount commits the authored fractional and zero values.
    expect(numberInput('LowerLimit').value).toBe('-52.5');
    expect(numberInput('UpperLimit').value).toBe('0');
    expect(data).toEqual({ UseLimits: true, LowerLimit: -52.5, UpperLimit: 0 });
    expect(onFieldEdit).not.toHaveBeenCalled();
  });

  it.each(limitFields)('keeps an invalid authored %s visible with limits off', async field => {
    await hydrateGroups();
    const data = { UseLimits: false, [field]: 'invalid' };
    const onFieldEdit = vi.fn();
    render(<ComponentSection {...props} componentType="Drive" data={data} onFieldEdit={onFieldEdit} />);
    // The hydrated mount retains the invalid authored row while committing the disabled gate.
    expect(limitRow(field)).not.toBeNull();
    for (const other of limitFields.filter(other => other !== field)) expect(limitRow(other)).toBeNull();
    expect(data).toEqual({ UseLimits: false, [field]: 'invalid' });
    expect(onFieldEdit).not.toHaveBeenCalled();
  });
});
