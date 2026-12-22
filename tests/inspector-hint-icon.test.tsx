// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { HintIcon } from '../src/core/hmi/rv-inspector-hint-icon';

afterEach(cleanup);
it('supports Tab focus, an accessible name, Escape and hover', async () => {
  const user = userEvent;
  render(<HintIcon label="About speed" text="The configured travel speed." />);
  const button = screen.getByRole('button', { name: 'About speed' });
  await user.tab();
  expect(document.activeElement).toBe(button);
  const tooltip = await screen.findByRole('tooltip');
  expect(tooltip.textContent).toBe('The configured travel speed.');
  expect(button.getAttribute('aria-describedby')).toBe(tooltip.id);
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  await user.tab();
  await user.hover(button);
  expect((await screen.findByRole('tooltip')).textContent).toBe('The configured travel speed.');
});
