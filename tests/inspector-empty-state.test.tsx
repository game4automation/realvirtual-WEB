// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { InspectorEmptyState } from '../src/core/hmi/rv-inspector-empty-state';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
afterEach(cleanup);
it('shows text and no action without a callback', () => {
  render(<InspectorEmptyState noun="entries" actionLabel="Add entry" />);
  expect(screen.getByText('No entries yet')).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});
it('reaches the action by Tab and activates with Enter', async () => {
  const action = vi.fn();
  render(<InspectorEmptyState noun="entries" actionLabel="Add entry" onAction={action} />);
  await userEvent.tab();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add entry' }));
  await userEvent.keyboard('{Enter}');
  expect(action).toHaveBeenCalledTimes(1);
});
it('renders the action as the filled add button (R-ADD (c), plan-2701)', () => {
  render(<InspectorEmptyState noun="entries" actionLabel="Add entry" onAction={() => {}} />);
  const button = screen.getByRole('button', { name: 'Add entry' });
  expect(button.hasAttribute('data-rv-add-action')).toBe(true);
  expect(button.className).toContain('MuiButton-contained');
  expect(button.querySelector('svg')).toBeTruthy();
});
it('disables the action', async () => {
  const action = vi.fn();
  render(<InspectorEmptyState noun="entries" actionLabel="Add entry" onAction={action} disabled />);
  expect(screen.getByRole('button').hasAttribute('disabled')).toBe(true);
  await userEvent.tab();
  await userEvent.keyboard('{Enter}');
  expect(action).not.toHaveBeenCalled();
});
it.each([false, true])('describes the header without changing its name (live=%s)', live => {
  render(<ComponentSection nodePath="Summary/Test" componentType="SummaryFixture" summary="Short summary"
    data={{}} overriddenFields={new Set()} consumedOnly={false} readOnlyLive={live}
    viewer={null} signalStore={null} onFieldEdit={() => {}} onFieldReset={() => {}} onResetComponent={() => {}} />);
  expect(screen.getByText('Short summary')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'SummaryFixture', description: 'Short summary' })).toBeTruthy();
});
