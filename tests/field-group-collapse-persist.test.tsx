// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '../src/core/engine/rv-mu-data-writer';
import '../src/core/engine/rv-barcode-reader';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { budgeted } from './helpers/wait-budget';

const STORAGE_KEY = 'rv-inspector-group-collapsed';
beforeAll(() => { localStorage.clear(); return ensureUiMeta(); });
afterEach(cleanup);

function section(componentType: string, nodePath: string) {
  return <ComponentSection componentType={componentType} nodePath={nodePath}
    data={{ Field: 'Code', TriggerOnEnter: true }} consumedOnly={true}
    overriddenFields={new Set()} viewer={null} signalStore={null}
    onFieldEdit={() => {}} onFieldReset={() => {}} onResetComponent={() => {}} />;
}
const toggle = (name: string) => screen.getByRole('button', { name });
const stored = (): string[] => JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');

describe('field group collapse persistence (inspector-editors 12, 13)', () => {
  it('survives remount and node changes, separates types and groups, and removes expanded entries', async () => {
    const view = render(section('MUDataWriter', 'Persist/A'));
    // The group view is a lazy chunk (plan-2396 K3): give it the shared wait budget, not findBy's 1 s default.
    await screen.findByRole('button', { name: 'Data' }, budgeted());
    expect(toggle('Data').tagName).toBe('BUTTON');
    expect(toggle('Data').getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle('Data'));
    expect(toggle('Data').getAttribute('aria-expanded')).toBe('false');
    expect(toggle('Trigger').getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelector<HTMLElement>('[data-field=Field]')!.hidden).toBe(true);
    expect(stored()).toEqual(['MUDataWriter:Data']);
    view.unmount();

    const next = render(section('MUDataWriter', 'Persist/B'));
    expect(toggle('Data').getAttribute('aria-expanded')).toBe('false');
    expect(toggle('Trigger').getAttribute('aria-expanded')).toBe('true');
    next.rerender(section('BarcodeReader', 'Persist/B'));
    expect(toggle('Data').getAttribute('aria-expanded')).toBe('true');
    expect(toggle('Trigger').getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle('Trigger'));
    expect(stored()).toEqual(['MUDataWriter:Data', 'BarcodeReader:Trigger']);
    next.rerender(section('MUDataWriter', 'Persist/C'));
    expect(toggle('Data').getAttribute('aria-expanded')).toBe('false');
    expect(toggle('Trigger').getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle('Data'));
    expect(stored()).toEqual(['BarcodeReader:Trigger']);
    next.rerender(section('BarcodeReader', 'Persist/C'));
    fireEvent.click(toggle('Trigger'));
    expect(stored()).toEqual([]);
  });
});
