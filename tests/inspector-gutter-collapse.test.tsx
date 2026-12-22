// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InspectorGutter, InspectorRow } from '../src/core/hmi/rv-inspector-row';
import { DetailsDisclosure } from '../src/core/hmi/rv-inspector-blocks';
import { FieldMessage } from '../src/core/hmi/rv-inspector-hint';

afterEach(cleanup);

describe('InspectorGutter', () => {
  it('moves a dot into the label when collapsed and restores it without remounting the input', () => {
    const row = (collapsed: boolean) => (
      <InspectorGutter collapsed={collapsed}>
        <InspectorRow label="Speed" dot={<i data-testid="dot" />}><input /></InspectorRow>
      </InspectorGutter>
    );
    const { container, rerender } = render(row(true));
    const input = screen.getByRole('textbox');
    const gutter = () => getComputedStyle(container.firstElementChild!).getPropertyValue('--rv-inspector-gutter');
    expect(gutter()).toBe('0px');
    expect(screen.getByText('Speed').contains(screen.getByTestId('dot'))).toBe(true);
    rerender(row(false));
    expect(gutter()).not.toBe('0px');
    expect(screen.getByText('Speed').previousElementSibling?.contains(screen.getByTestId('dot'))).toBe(true);
    expect(screen.getByRole('textbox')).toBe(input);
  });

  it('keeps the chevron inline and the trailing control separate from the disclosure toggle', () => {
    const action = vi.fn();
    render(
      <InspectorGutter collapsed>
        <DetailsDisclosure title="Details" summaryWrap summary={<span>Long summary</span>}
          trailing={<button onClick={action}>Locations</button>}>
          <FieldMessage id="note" severity="info" text="Missing link." action={{ label: 'Review', onClick: action }} />
        </DetailsDisclosure>
      </InspectorGutter>,
    );
    expect(screen.getByText('Details').querySelector('svg')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Locations' }));
    expect(action).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(screen.getByText('Details'));
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(action).toHaveBeenCalledTimes(2);
  });
});
