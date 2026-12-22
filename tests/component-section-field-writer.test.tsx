// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ComponentSection, loadFieldGroups, type ComponentSectionProps } from '../src/core/hmi/rv-component-section';
import { registerComponentSchema, registerFieldWriteCommand } from '../src/core/engine/rv-component-registry';
import { registerUiMeta } from '../src/core/engine/rv-ui-meta';
import { commandRegistry, type CommandDescriptor, type ExecutedEvent } from '../src/core/hmi/rv-command-registry';
import { fieldRejection } from '../src/core/hmi/component-commands';
import { makeInlineSlotFixture } from './_inline-slot-fixture';

const type = 'OwnedBooleanFixture', command = 'test.setOwnedBoolean';
const path = 'Axis';
type Args = { path: string; type: string; value: unknown };
const run = vi.fn((_ctx: unknown, args: Args) => args);
let refuse: string | undefined;
let unregister: () => void;

beforeAll(async () => {
  registerComponentSchema(type, {
    Optional: { type: 'boolean', unsetLabel: 'Viewer default' },
    Plain: { type: 'boolean' },
    Count: { type: 'number', min: 0 },
    Readout: { type: 'boolean', readonly: true },
  });
  registerFieldWriteCommand(type, 'Optional', command);
  registerFieldWriteCommand(type, 'Count', command);
  registerUiMeta(type, { rules: [{ id: 'count-limit', rule: 'lessOrEqual', left: 'Count', right: 10,
    severity: 'error', message: 'Count must not exceed ten' }] });
  await loadFieldGroups();
});

beforeEach(() => {
  refuse = undefined;
  run.mockClear();
  const impl = { enabled: () => refuse ? { reason: refuse } : true as const, run,
    resolveArgs: (_ctx: unknown, args: Args) => args };
  const descriptor: CommandDescriptor<Args, Args> = {
    id: command, label: 'Set optional boolean', scope: 'none', readOnly: false, macro: true,
    available: true, unavailableReason: 'Unavailable',
    argsSchema: { path: 'string', type: 'string', value: 'boolean' },
    eagerImpl: impl, impl: async () => impl,
  };
  unregister = commandRegistry.register(descriptor);
});
afterEach(() => { cleanup(); unregister(); localStorage.clear(); });

function setup(options: { writer?: boolean; value?: unknown; readOnly?: boolean } = {}) {
  const fixture = makeInlineSlotFixture({ withManager: false });
  const generic = vi.fn();
  const data = { Optional: options.value ?? null, Plain: false, Count: 1, Readout: true };
  const fieldWriter: ComponentSectionProps['fieldWriter'] = field => ['Optional', 'Count'].includes(field)
    ? { command, args: value => ({ path, type, value }) } : undefined;
  const props: ComponentSectionProps = {
    nodePath: path, componentType: type, data, consumedOnly: true, overriddenFields: new Set(),
    onFieldEdit: generic, onFieldReset: vi.fn(), onResetComponent: vi.fn(),
    viewer: fixture.viewer, signalStore: fixture.store, readOnlyLive: options.readOnly,
    fieldWriter: options.writer === false ? undefined : fieldWriter,
  };
  const view = render(<ComponentSection {...props} />);
  return { ...fixture, ...view, props, generic, data };
}

function choose(label: string) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Optional' }));
  fireEvent.click(screen.getByRole('option', { name: label }));
}

describe('ComponentSection field owner writer (plan-2523, Phase 0 of 9.12)', () => {
  it.each([['On', true], ['Off', false], ['Viewer default', null]] as const)(
    'dispatches %s as %s through the owner command with the explicit row target', async (label, value) => {
      const { generic, data } = setup({ value: value === null ? true : null });
      const before = { ...data };
      expect(run).not.toHaveBeenCalled();
      choose(label);
      await waitFor(() => expect(run).toHaveBeenCalledExactlyOnceWith(expect.anything(), { path, type, value }));
      expect(generic).not.toHaveBeenCalled();
      expect(data).toEqual(before); // The view never mutates component data itself.
    },
  );

  it('preserves the generic ownership refusal, including the command name', () => {
    const { generic } = setup({ writer: false, value: true });
    expect(fieldRejection(type, 'Optional', false, { Optional: true })).toContain(command);
    choose('Off');
    expect(screen.getAllByText(new RegExp(command.replaceAll('.', '\\.'))).length).toBeGreaterThan(0);
    expect(generic).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('keeps fields without an owner writer on the supplied generic callback', () => {
    const { generic } = setup();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Plain' }));
    expect(generic).toHaveBeenCalledExactlyOnceWith('Plain', true);
    expect(run).not.toHaveBeenCalled();
  });

  it('shows a command refusal beside the field and emits no successful execution', async () => {
    refuse = 'The document is locked';
    const events: ExecutedEvent[] = [];
    const stop = commandRegistry.onExecuted(event => { if (event.id === command) events.push(event); });
    try {
      const { container, generic } = setup();
      choose('On');
      const error = await screen.findByText(refuse);
      expect(container.querySelector('[data-field="Optional"]')!.contains(error)).toBe(true);
      expect(events).toHaveLength(1);
      expect(events[0].result).toMatchObject({ ok: false, reason: refuse });
      expect(run).not.toHaveBeenCalled();
      expect(generic).not.toHaveBeenCalled();
      refuse = undefined;
      choose('Off');
      await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByText('The document is locked')).toBeNull());
    } finally { stop(); }
  });

  it('still checks descriptor constraints and field rules for owner writes', () => {
    expect(fieldRejection(type, 'Optional', 'wrong', {}, undefined, { ownedWriter: true })).toBe('Expected boolean');
    expect(fieldRejection(type, 'Readout', false, {}, undefined, { ownedWriter: true })).toContain('read-only');
    expect(fieldRejection(type, 'Count', -1, {}, undefined, { ownedWriter: true })).toContain('Minimum');
    setup();
    const input = screen.getByRole('textbox', { name: 'Count' });
    fireEvent.change(input, { target: { value: '11' } });
    fireEvent.blur(input);
    expect(screen.getAllByText('Count must not exceed ten').length).toBeGreaterThan(0);
    expect(run).not.toHaveBeenCalled();
  });

  it('exposes no owner write control in read-only mode', () => {
    const { generic } = setup({ readOnly: true });
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(generic).not.toHaveBeenCalled();
  });

  it('does not run a lazy owner command after the section switches to another target', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    unregister();
    unregister = commandRegistry.register<Args, Args>({
      id: command, label: 'Delayed owner', scope: 'none', readOnly: false,
      available: true, unavailableReason: 'Unavailable', argsSchema: {},
      impl: async () => { await gate; return { enabled: () => true, run }; },
    });
    const events: ExecutedEvent[] = [];
    const stop = commandRegistry.onExecuted(event => { if (event.id === command) events.push(event); });
    try {
      const { rerender, props, generic } = setup();
      choose('On');
      rerender(<ComponentSection {...props} nodePath="AnotherNode" />);
      release();
      await waitFor(() => expect(events).toHaveLength(1));
      expect(events[0].result.ok).toBe(false);
      expect(run).not.toHaveBeenCalled();
      expect(generic).not.toHaveBeenCalled();
      expect(screen.queryByTestId('variant-field-error')).toBeNull();
    } finally { release(); stop(); }
  });
});
