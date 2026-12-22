// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { setFieldReferenceContext } from '../src/core/engine/rv-reference-context';
import { ReferencePickerRow } from '../src/core/hmi/ReferencePickerRow';
import { ReferenceChip } from '../src/core/hmi/reference-chip';
import { componentColor } from '../src/core/hmi/rv-inspector-helpers';
import { ACCENT, ERROR, INK_HIGH, INK_LOW } from '../src/core/hmi/shared-sx';
import { referenceChipFixture, ref } from './helpers/reference-chip-fixture';
afterEach(cleanup);
it('uses accent colours for resolved references and preserves pending, disabled and missing colours', () => {
  const view = render(<ReferenceChip name="A1" type="Drive" state="resolved" title="Cell/Module/A1" breadcrumb="Module" />);
  const colour = (token: string) => {
    const probe = document.createElement('span');
    probe.style.color = token;
    document.body.append(probe);
    const computed = getComputedStyle(probe).color;
    probe.remove();
    return computed;
  };
  const accent = colour(ACCENT);
  for (const state of ['resolved', 'pending', 'disabled', 'missing'] as const) {
    view.rerender(<ReferenceChip name="A1" type="Drive" state={state} title="Cell/Module/A1" breadcrumb="Module" />);
    const chip = within(screen.getByRole('group', { name: 'A1 reference' }));
    const nameColour = getComputedStyle(chip.getByText('A1')).color;
    expect(nameColour).toBe(colour(state === 'resolved' ? ACCENT : state === 'missing' ? ERROR : INK_HIGH));
    if (state !== 'resolved') expect(nameColour).not.toBe(accent);
    const typeColour = colour(state === 'resolved' ? ACCENT : componentColor('Drive'));
    expect(getComputedStyle(chip.getByText('Drive')).color).toBe(typeColour);
    expect(getComputedStyle(chip.getByRole('button', { name: 'A1' }).querySelector('svg')!).color).toBe(typeColour);
    expect(getComputedStyle(chip.getByText('Module')).color).toBe(colour(INK_LOW));
    expect(getComputedStyle(chip.getByText('›')).color).toBe(colour(INK_LOW));
  }
});

it('retains the stored value through resolved, pending, disabled, missing and re-enabled states', () => {
  const f = referenceChipFixture(), edit = vi.fn(), value = ref('A1'), before = structuredClone(value);
  const view = () => <ReferencePickerRow fieldName="Target" value={value} target={{ kind: 'node' }}
    viewer={f.viewer} nodePath="Cell/Owner" onEdit={edit} />;
  render(view());
  for (const state of ['resolved', 'pending', 'disabled', 'missing', 'resolved'] as const) {
    act(() => { f.state(state); f.emit('layout-content-added'); });
    const chip = screen.getByRole('group', { name: 'A1 reference' });
    expect(chip.getAttribute('data-reference-state')).toBe(state);
    if (state !== 'resolved') {
      expect(within(chip).getByText(state)).toBeTruthy(); expect(chip.querySelectorAll('svg').length).toBeGreaterThan(1);
    }
    expect(value).toEqual(before); expect(edit).not.toHaveBeenCalled();
  }
});
it('shows placement breadcrumbs and preserves an explicitly unresolved reference', () => {
  const f = referenceChipFixture(), edit = vi.fn();
  const value = ref('Module/Carriage');
  const ui = render(<ReferencePickerRow fieldName="Target" value={value} target={{ kind: 'node' }}
    viewer={f.viewer} nodePath="Cell/Owner" onEdit={edit} />);
  // F7: the breadcrumb is the placement name only; the target name stays its own readable span.
  expect(screen.getByText('Module')).toBeTruthy(); expect(screen.getByText('Carriage')).toBeTruthy();
  const missing = { type: 'ComponentReference', unresolvedPath: 'Missing', reason: 'ambiguous', componentType: 'Drive' };
  ui.rerender(<ReferencePickerRow fieldName="Target" value={missing} target={{ kind: 'node' }}
    viewer={f.viewer} nodePath="Cell/Owner" onEdit={edit} />);
  expect(screen.getByText('Missing')).toBeTruthy(); expect(screen.getByText('missing')).toBeTruthy();
  expect(missing.reason).toBe('ambiguous'); expect(edit).not.toHaveBeenCalled();
});

it('reads the reference in the document that stores its field override', () => {
  const f = referenceChipFixture();
  setFieldReferenceContext(f.owner, 'Fixture', 'Target', { occurrence: 'outer' });
  const read = vi.spyOn(f.viewer.registry!, 'readStoredRef');
  render(<ReferencePickerRow fieldName="Target" componentType="Fixture" value={ref('A1')}
    target={{ kind: 'node' }} viewer={f.viewer} nodePath="Cell/Owner" onEdit={vi.fn()} />);
  expect(read).toHaveBeenCalledWith(f.owner, 'A1', { context: { occurrence: 'outer' } });
});

it('shows the authored name after loader deduplication while navigation keeps the canonical path', () => {
  const f = referenceChipFixture(), value = ref('A1');
  f.root.getObjectByName('A1')!.userData._rvOrigName = 'AuthoredAxis';
  render(<ReferencePickerRow fieldName="Target" value={value} target={{ kind: 'node' }}
    viewer={f.viewer} nodePath="Cell/Owner" onEdit={vi.fn()} />);
  expect(screen.getByRole('button', { name: 'AuthoredAxis' }).getAttribute('title')).toBe('Cell/A1');
  expect(value).toEqual(ref('A1'));
});
