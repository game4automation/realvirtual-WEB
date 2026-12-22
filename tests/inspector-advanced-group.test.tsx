// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useRef, useState } from 'react';
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { registerUiMeta } from '../src/core/engine/rv-ui-meta';
import { ADVANCED_GROUP, chunkByGroup, renderFieldGroups } from '../src/core/hmi/rv-field-groups';
import { hasFieldGroups } from '../src/core/hmi/rv-field-group-meta';
import { persistCollapsed } from '../src/core/hmi/collapse';
const type = 'AdvancedTestFixture';
registerUiMeta(type, { fields: { Debug: { advanced: true }, Tolerance: { advanced: true }, Limit: { group: 'Limits' } } });
const entries = [['Debug', 0], ['Speed', 1], ['Enabled', 1], ['Limit', 10], ['Tolerance', 0.01]] as const;
afterEach(() => { cleanup(); persistCollapsed('rv-inspector-advanced-open', type, false); });
function Fixture({ edit = false }: { edit?: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const [, refresh] = useState(0);
  return <div ref={root}>{renderFieldGroups(type, type, entries,
    ([field]) => <input aria-label={field} />,
    () => refresh(n => n + 1), root.current, type, field => edit && field === 'Debug' ? {} : undefined)}</div>;
}
it('collects Advanced last and opens with Tab and Enter', async () => {
  const view = render(<Fixture />);
  const toggles = screen.getAllByRole('button');
  expect(toggles.map(button => button.textContent)).toEqual(['Limits', 'Advanced']);
  expect(toggles[1].getAttribute('aria-expanded')).toBe('false');
  expect(view.container.querySelector<HTMLElement>('[data-field="Debug"]')!.hidden).toBe(true);
  for (let i = 0; i < 5; i++) await userEvent.tab();
  expect(document.activeElement).toBe(toggles[1]);
  await userEvent.keyboard('{Enter}');
  expect(toggles[1].getAttribute('aria-expanded')).toBe('true');
  expect(view.container.querySelector<HTMLElement>('[data-field="Debug"]')!.hidden).toBe(false);
});
it('keeps ungrouped row order unchanged', () => {
  const rows = [['Z', 1], ['A', 2], ['M', 3]] as const;
  const view = render(<>{renderFieldGroups('UngroupedFixture', 'UngroupedFixture', rows, ([field]) => <span>{field}</span>, () => {})}</>);
  expect(Array.from(view.container.querySelectorAll('[data-field]')).map(row => row.getAttribute('data-field'))).toEqual(['Z', 'A', 'M']);
  expect(screen.queryByRole('button')).toBeNull();
});
it('opens when edit state arrives and preserves the draft on toggle', () => {
  const view = render(<Fixture />);
  view.rerender(<Fixture edit />);
  const toggle = screen.getByRole('button', { name: 'Advanced' });
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(toggle);
  expect(view.container.querySelector<HTMLElement>('[data-field="Debug"]')!.hidden).toBe(false);
});
// An authored group named "Advanced" cannot exist (generator and inspector-group-annotation drift
// test refuse it, any case); the block's key is a symbol, so it never meets an authored name anyway.
it('detects advanced-only grouping and keys the block apart from authored groups', () => {
  expect(chunkByGroup(type, [['Debug', 0], ['Speed', 1]]).map(chunk => chunk.group)).toEqual([null, ADVANCED_GROUP]);
  expect(hasFieldGroups(type, ['Debug'])).toBe(true);
  expect(hasFieldGroups(type, ['Speed'])).toBe(false);
  render(<>{renderFieldGroups(type, type, [['Debug', 0], ['Speed', 1]], ([field]) => <span>{field}</span>, () => {})}</>);
  expect(screen.getByRole('button', { name: 'Advanced' }).getAttribute('aria-expanded')).toBe('false');
});

it('keeps a group draft visible and preserves focused editor identity', () => {
  const view = render(<Fixture />);
  const row = view.container.querySelector<HTMLElement>('[data-field="Debug"]')!;
  row.dataset.groupDraft = 'true';
  view.rerender(<Fixture />);
  expect(row.hidden).toBe(false);
  const input = screen.getByRole('textbox', { name: 'Debug' });
  input.focus();
  view.rerender(<Fixture />);
  expect(document.activeElement).toBe(input);
  expect(row.hidden).toBe(false);
});
