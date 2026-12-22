// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Object3D } from 'three';
import { InputRow } from '../src/core/hmi/ContextMenuLayer';
import { ContextMenuStore, type ContextMenuItem } from '../src/core/hmi/context-menu-store';

const target = { path: '/test', node: new Object3D(), types: [], extras: {} };
const description = 'Creates a task for an AI agent connected via MCP.';

function renderInput(options: { description?: string; icon?: string } = {}) {
  const store = new ContextMenuStore();
  const item: ContextMenuItem = {
    id: 'task', label: 'Add note...', icon: options.icon,
    input: { description: options.description, placeholder: 'Describe the change...', onSubmit: vi.fn() },
  };
  store.register({ pluginId: 'test', items: [item] });
  store.open({ x: 0, y: 0 }, target);
  const onInputSubmit = vi.fn();
  render(<InputRow item={store.getSnapshot().items[0]} target={target} onInputSubmit={onInputSubmit} />);
  return onInputSubmit;
}

afterEach(cleanup);

describe('context menu input label', () => {
  it('preserves the resolved label, icon and description', async () => {
    renderInput({ icon: 'smart_toy', description });
    const header = screen.getByTestId('ctx-input-label');
    expect(header).toHaveTextContent('Add note...');
    expect(within(header).getByTestId('SmartToyIcon').tagName.toLowerCase()).toBe('svg');
    expect(screen.getByTestId('ctx-input-help')).toHaveTextContent(description);
    fireEvent.mouseOver(header);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(description);
  });

  it.each([undefined, 'unknown', 'constructor'])('omits helper text and unsupported icon %s', (icon) => {
    const submit = renderInput({ icon });
    expect(screen.getByTestId('ctx-input-label')).toHaveTextContent('Add note...');
    expect(screen.getByTestId('ctx-input-label').querySelector('svg')).toBeNull();
    expect(screen.queryByTestId('ctx-input-help')).toBeNull();
    const field = screen.getByPlaceholderText('Describe the change...');
    fireEvent.change(field, { target: { value: '  Update this  ' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ id: 'task' }), 'Update this', target);
  });
});
