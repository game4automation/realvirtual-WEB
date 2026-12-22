// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2701 §9 — AddActionButton, the one add of realvirtual WEB (R-ADD):
 * outlined in the accent colour with the plus icon, filled only as `primary`,
 * centred in its own row (or inline with `align="start"`), and as a view of a
 * command: data attributes, one `execute(..., {origin:'ui'})`, the refusal as tooltip.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { AddActionButton } from '../src/core/hmi/rv-add-action-button';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';

/** Enough viewer for a scope 'none' command context. */
const viewer = { documentOpenId: 1, currentModelRoot: null } as unknown as RVViewer;

afterEach(cleanup);

function registerProbe(id: string, enabled: () => true | { reason: string }) {
  const impl = { enabled, run: vi.fn((_ctx: unknown, _args: unknown) => undefined),
    resolveArgs: (_ctx: unknown, args: unknown) => args };
  const off = commandRegistry.register({ id, label: 'Probe add', scope: 'none',
    readOnly: false, available: true, unavailableReason: '', argsSchema: { name: 'string' },
    eagerImpl: impl, impl: async () => impl });
  return { impl, off };
}

describe('AddActionButton (plan-2701)', () => {
  it('is outlined with the add icon by default and contained as primary', () => {
    render(<>
      <AddActionButton label="Add bridge…" onClick={() => {}} data-testid="outline" />
      <AddActionButton label="Add bridge…" variant="primary" onClick={() => {}} data-testid="primary" />
    </>);
    const outline = screen.getByTestId('outline');
    expect(outline.className).toContain('MuiButton-outlined');
    expect(outline.className).toContain('MuiButton-colorPrimary');
    expect(outline.querySelector('.MuiButton-startIcon svg')).toBeTruthy();
    expect(outline.hasAttribute('data-rv-add-action')).toBe(true);
    expect(screen.getByTestId('primary').className).toContain('MuiButton-contained');
  });

  it('centres in its own full-width row by default and renders inline with align="start"', () => {
    render(<>
      <AddActionButton label="Add path" onClick={() => {}} data-testid="center" />
      <AddActionButton label="Add path" align="start" onClick={() => {}} data-testid="start" />
    </>);
    // The button sits in its (always rendered) tooltip wrapper inside the row.
    const row = screen.getByTestId('center').closest('.rv-add-action-row') as HTMLElement;
    expect(row).not.toBeNull();
    expect(getComputedStyle(row).justifyContent).toBe('center');
    expect(getComputedStyle(row).display).toBe('flex');
    expect(screen.getByTestId('start').closest('.rv-add-action-row')).toBeNull();
  });

  it('has an accessible name, is reached by Tab and fires on Enter', async () => {
    const onClick = vi.fn();
    render(<AddActionButton label="Add topic" onClick={onClick} />);
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add topic' }));
    await userEvent.keyboard('{Enter}');
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('with a command: data attributes, one execute with origin ui, no onClick', async () => {
    const { impl, off } = registerProbe('test.addProbe2701', () => true);
    const onClick = vi.fn();
    try {
      render(<AddActionButton label="Add probe" onClick={onClick}
        command={{ id: 'test.addProbe2701', args: () => ({ name: 'x' }), viewer }} />);
      const button = screen.getByRole('button', { name: 'Add probe' });
      expect(button.getAttribute('data-rv-command-id')).toBe('test.addProbe2701');
      await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
      button.click();
      await waitFor(() => expect(impl.run).toHaveBeenCalledTimes(1));
      expect(impl.run.mock.calls[0][1]).toEqual({ name: 'x' });
      expect((impl.run.mock.calls[0][0] as { origin?: string }).origin).toBe('ui');
      expect(onClick).not.toHaveBeenCalled();
    } finally { off(); }
  });

  it('with a refusing command: disabled, and the command\'s reason is the tooltip', async () => {
    const { impl, off } = registerProbe('test.addRefused2701', () => ({ reason: 'The document is read-only' }));
    try {
      render(<AddActionButton label="Add refused" command={{ id: 'test.addRefused2701', viewer }} />);
      const button = screen.getByRole('button', { name: 'Add refused' });
      await waitFor(() => expect(button.hasAttribute('disabled')).toBe(true));
      await userEvent.hover(button.parentElement!);
      expect(await screen.findByText('The document is read-only')).toBeTruthy();
      expect(impl.run).not.toHaveBeenCalled();
    } finally { off(); }
  });

  it('shows a disabledReason for a plain disabled opener', async () => {
    render(<AddActionButton label="New…" disabled disabledReason="This project is read-only." onClick={() => {}} />);
    const button = screen.getByRole('button', { name: 'New…' });
    expect(button.hasAttribute('disabled')).toBe(true);
    await userEvent.hover(button.parentElement!);
    expect(await screen.findByText('This project is read-only.')).toBeTruthy();
  });

  // plan-2701 P2 review fix 3: an explaining tooltip, and the refusal reason wins over it.
  it('shows its tooltip while enabled; a refusal reason replaces it', async () => {
    const view = render(<AddActionButton label="Add bodies (2)" tooltip="Give every massless link a steel body." onClick={() => {}} />);
    await userEvent.hover(screen.getByRole('button', { name: 'Add bodies (2)' }).parentElement!);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Give every massless link a steel body.');
    view.rerender(<AddActionButton label="Add bodies (2)" tooltip="Give every massless link a steel body." disabled disabledReason="Read-only" onClick={() => {}} />);
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe('Read-only'));
  });

  // plan-2701 P2 review fix 3 / LOP #832: the tooltip wrapper is always there, so neither an
  // explaining tooltip nor a refusal reason that comes and goes remounts the <button>.
  it('keeps the same focused button while its tooltip or a refusal reason comes and goes', async () => {
    const { off } = registerProbe('test.addFocus2701', () => ({ reason: 'Read-only' }));
    const Probe = ({ tooltip, refuse }: { tooltip?: string; refuse?: boolean }) =>
      <AddActionButton label="Add target" tooltip={tooltip} onClick={() => {}}
        command={refuse ? { id: 'test.addFocus2701', viewer } : undefined} />;
    try {
      const view = render(<Probe tooltip="Make the selection a waypoint" />);
      const button = screen.getByRole('button', { name: 'Add target' });
      await userEvent.tab();
      expect(document.activeElement).toBe(button);
      // The tooltip goes and returns: same element, focus stays.
      view.rerender(<Probe />);
      expect(screen.getByRole('button', { name: 'Add target' })).toBe(button);
      expect(document.activeElement).toBe(button);
      view.rerender(<Probe tooltip="Make the selection a waypoint" />);
      expect(document.activeElement).toBe(button);
      // A refusal reason comes (the button is disabled) and goes: still the same element.
      view.rerender(<Probe tooltip="Make the selection a waypoint" refuse />);
      await waitFor(() => expect(button.hasAttribute('disabled')).toBe(true));
      expect(screen.getByRole('button', { name: 'Add target' })).toBe(button);
      act(() => { view.rerender(<Probe tooltip="Make the selection a waypoint" />); });
      expect(screen.getByRole('button', { name: 'Add target' })).toBe(button);
      expect(button.hasAttribute('disabled')).toBe(false);
    } finally { off(); }
  });

  // plan-2701 P2 review fix 4: a describing note reaches the real <button>.
  it('passes aria-describedby to the button', () => {
    render(<><AddActionButton label="Add image…" aria-describedby="add-note" onClick={() => {}} /><span id="add-note">Stays local</span></>);
    const button = screen.getByRole('button', { name: 'Add image…' });
    expect(button.getAttribute('aria-describedby')).toBe('add-note');
    expect(button).toHaveAccessibleDescription('Stays local');
  });
});
