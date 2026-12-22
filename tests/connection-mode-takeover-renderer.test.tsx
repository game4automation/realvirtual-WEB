// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * ConnectionMode.Takeover is a REGISTERED field presentation (inspector-editors 3): the standard
 * enum editor plus the transition hint, shown before the commit. The shared row and write path carry
 * no component-type branch for it.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import rowSource from '../src/core/hmi/rv-field-row.tsx?raw';
import resolverSource from '../src/core/hmi/rv-value-resolver.ts?raw';
import '../src/core/engine/rv-connection-mode';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import {
  registerConnectionModeFieldRenderers, TAKEOVER_TRANSITION_HINT, TAKEOVER_TRANSITION_HINT_ID,
} from '../src/core/hmi/rv-connection-mode-field-renderer';

afterEach(cleanup);

describe('ConnectionMode.Takeover registered presentation', () => {
  it('registers a value presentation for (ConnectionMode, Takeover) only', () => {
    registerConnectionModeFieldRenderers();
    expect(fieldRendererRegistry.getRenderer('ConnectionMode', 'Takeover')).not.toBeNull();
    expect(fieldRendererRegistry.isValueEditor('ConnectionMode', 'Takeover')).toBe(true);
    expect(fieldRendererRegistry.getRenderer('ConnectionMode', 'StartMode')).toBeNull();
  });

  it.each(['Model', 'Signal'])('shows the schema enum and the hint before the commit (value %s)', value => {
    registerConnectionModeFieldRenderers();
    const onFieldEdit = vi.fn();
    render(<ComponentSection
      nodePath="Mode" componentType="ConnectionMode" data={{ Takeover: value }}
      overriddenFields={new Set()} consumedOnly={true} onFieldEdit={onFieldEdit} onFieldReset={() => {}}
      onResetComponent={() => {}} viewer={null} signalStore={null}
    />);
    const hint = screen.getByText(TAKEOVER_TRANSITION_HINT);
    expect(hint.closest('[role="status"]')?.id).toBe(TAKEOVER_TRANSITION_HINT_ID);
    expect(onFieldEdit).not.toHaveBeenCalled();
    const select = screen.getByRole('combobox', { name: 'Takeover' });
    expect(select.textContent).toBe(value);
    fireEvent.mouseDown(select);
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Model', 'Signal']);
    fireEvent.click(screen.getByRole('option', { name: value === 'Signal' ? 'Model' : 'Signal' }));
    expect(onFieldEdit).toHaveBeenCalledWith('Takeover', value === 'Signal' ? 'Model' : 'Signal');
  });

  it('the hint states the controlled stop and the need for a new start (exact text)', () => {
    expect(TAKEOVER_TRANSITION_HINT).toBe('Changing Takeover immediately switches the running takeover, including connected sources and reconnect holds. Axes driven by newly claimed signals stop; positioning commands need a new start (a component that only follows a destination value needs a changed destination). Undo restores the previous scope.');
    expect(TAKEOVER_TRANSITION_HINT_ID).toBe('rv-takeover-transition-hint');
  });

  it('keeps component-type branches for ConnectionMode out of the shared row and write path', () => {
    for (const [file, source] of [['rv-field-row.tsx', rowSource], ['rv-value-resolver.ts', resolverSource]]) {
      expect(source, file).not.toMatch(/componentType\s*===\s*'ConnectionMode'/);
    }
  });
});
