// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ComponentSection, runtimeRow } from '../src/core/hmi/rv-component-section';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { fieldDisplayLabel } from '../src/core/hmi/rv-field-label';

const type = 'ReadonlySettingsFixture';
beforeAll(() => registerComponentSchema(type, {
  physicsEnabled: { type: 'boolean', unsetLabel: 'Viewer default' },
  fixedTimeStepHz: { type: 'number', default: 60 },
  gridSizeMm: { type: 'number', default: 500 },
  catalogUrls: { type: 'json' },
}));
afterEach(() => { cleanup(); localStorage.clear(); });

function section(data: Record<string, unknown>, isFieldVisible?: (field: string) => boolean, onFieldEdit = vi.fn()) {
  return <ComponentSection nodePath="Root" componentType={type} data={data} overriddenFields={new Set()}
    consumedOnly={false} readOnlyLive isFieldVisible={isFieldVisible} onFieldEdit={onFieldEdit}
    onFieldReset={vi.fn()} onResetComponent={vi.fn()} viewer={null} signalStore={null} />;
}

describe('filtered readOnlyLive (plan-2523, 9.10)', () => {
  it('seeds accepted absent schema fields read-only without modifying data', () => {
    const data = {}, onFieldEdit = vi.fn();
    const { container } = render(section(data, field => ['physicsEnabled', 'fixedTimeStepHz'].includes(field), onFieldEdit));
    expect(screen.getByText(fieldDisplayLabel('physicsEnabled'))).toBeTruthy();
    expect(screen.getByText('Viewer default')).toBeTruthy();
    expect(screen.getByText('60')).toBeTruthy();
    expect(screen.queryByText(fieldDisplayLabel('gridSizeMm'))).toBeNull();
    expect(container.querySelector('input,select,textarea')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(data).toEqual({});
    expect(onFieldEdit).not.toHaveBeenCalled();
  });

  it('splits two SceneSettings-like entries without showing any field twice', () => {
    const data = { fixedTimeStepHz: 250, gridSizeMm: 1250, catalogUrls: ['legacy'], _internal: 7, Unrelated: false };
    render(<><div data-testid="simulation">{section(data, field => ['fixedTimeStepHz', 'physicsEnabled'].includes(field))}</div>
      <div data-testid="layout">{section(data, field => ['gridSizeMm', 'catalogUrls'].includes(field))}</div></>);
    const simulation = within(screen.getByTestId('simulation')), layout = within(screen.getByTestId('layout'));
    expect(simulation.getByText('Viewer default')).toBeTruthy();
    expect(simulation.getByText('250')).toBeTruthy();
    expect(layout.getByText('1250')).toBeTruthy();
    for (const field of ['physicsEnabled', 'fixedTimeStepHz', 'gridSizeMm', 'catalogUrls']) {
      expect(screen.getAllByText(fieldDisplayLabel(field))).toHaveLength(1);
    }
    expect(simulation.queryByText(fieldDisplayLabel('gridSizeMm'))).toBeNull();
    expect(layout.queryByText(fieldDisplayLabel('physicsEnabled'))).toBeNull();
    expect(screen.queryByText('Unrelated')).toBeNull();
    expect(screen.queryByText('_internal')).toBeNull();
  });

  it('respects a filter even for invalid stored values and unknown fields', () => {
    render(section({ physicsEnabled: 'bad stored boolean', Unknown: 'hidden' }, () => false));
    expect(screen.queryByText('bad stored boolean')).toBeNull();
    expect(screen.queryByText('hidden')).toBeNull();
    expect(screen.queryByText('Viewer default')).toBeNull();
  });

  it('keeps the unfiltered stored-key path, runtime formatting and keyboard actions unchanged', () => {
    const navigate = vi.fn();
    render(section({ State: runtimeRow('Running'), Partner: runtimeRow('Peer', { onClick: navigate }), _internal: 'hidden' }));
    expect(screen.getByText('Running')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Peer' }), { key: 'Enter' });
    expect(navigate).toHaveBeenCalledTimes(1);
    for (const field of ['physicsEnabled', 'fixedTimeStepHz', 'gridSizeMm', 'catalogUrls']) {
      expect(screen.queryByText(fieldDisplayLabel(field))).toBeNull();
    }
    expect(screen.queryByText('hidden')).toBeNull();
    const header = screen.getByRole('button', { name: type });
    fireEvent.keyDown(header, { key: 'Enter' });
    expect(screen.queryByText('Running')).toBeNull();
    fireEvent.keyDown(header, { key: ' ' });
    expect(screen.getByText('Running')).toBeTruthy();
  });
});
