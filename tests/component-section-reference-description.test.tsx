// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { Object3D } from 'three';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { TooltipTestTheme } from './helpers/tooltip-clock';

const descriptions = vi.hoisted(() => ({ loaded: false, listeners: new Set<() => void>(), finish: null as null | (() => void) }));
vi.mock('../src/core/engine/rv-component-schema-info', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/engine/rv-component-schema-info')>();
  return { ...actual,
    descriptionsLoaded: () => descriptions.loaded,
    subscribeDescriptions: (listener: () => void) => {
      descriptions.listeners.add(listener); return () => { descriptions.listeners.delete(listener); };
    },
    ensureDescriptions: () => new Promise<void>(resolve => {
      descriptions.finish = () => { descriptions.loaded = true; descriptions.listeners.forEach(listener => listener()); resolve(); };
    }),
    // Only the base type owns the description: the section must normalize numbered instances.
    getFieldDescription: (type: string, field: string) => descriptions.loaded && type === 'LogicStep_WaitForSensor' && field === 'Sensor'
      ? 'Sensor to wait for.' : '',
  };
});
vi.mock('../src/plugins/signal-bind/unit-scale-badge', () => {
  const badges = new Map(); return { useUnitScaleBadges: () => badges };
});

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
afterEach(() => {
  cleanup(); setActiveAssetContext(null);
  if (vi.isFakeTimers()) vi.clearAllTimers();
  vi.useRealTimers();
  expect(descriptions.listeners.size).toBe(0);
  descriptions.loaded = false; descriptions.finish = null;
});

// The tooltip body is a lazy module (plan-2446 1c). Resolve it before the trigger: under load the
// dynamic import alone outlasted waitFor (365-m14, 3 of 5 red). Importing it requests no descriptions;
// only the rendered body does, which the cases below still observe.
beforeAll(async () => { await import('../src/core/hmi/rv-field-tooltip'); });

describe('general reference picker descriptions in ComponentSection (S7)', () => {
  it.each(['LogicStep_WaitForSensor', 'LogicStep_WaitForSensor_2'])('loads the description and exposes it on real Tab focus for %s', async componentType => {
    // Native input: real timers, polling accepted (LOP #365).
    vi.useRealTimers();
    const viewer = { currentModelRoot: new Object3D() } as never;
    setActiveAssetContext({ viewer, doc: {} as never });
    persistCollapsed('rv-inspector-section-collapsed', `ReferenceDescription/Step:${componentType}`, false);
    const view = render(<ComponentSection nodePath="ReferenceDescription/Step" componentType={componentType}
      data={{ Sensor: null }} overriddenFields={new Set()} consumedOnly viewer={viewer} signalStore={null}
      onFieldEdit={vi.fn()} onFieldReset={() => {}} onResetComponent={() => {}} />, { wrapper: TooltipTestTheme });
    // The lazy picker module's settlement inside act commits the Sensor row.
    await act(async () => { await import('../src/core/hmi/ReferencePickerRow'); });
    expect(screen.getByText('Sensor')).toBeTruthy();
    // This is the section's editable picker path, not a FieldRow reference display.
    // The picker import and React commit above replace combobox polling.
    expect(screen.getByRole('button', { name: 'Sensor: choose Sensor' })).toBeTruthy();
    expect(screen.queryByRole('tooltip')).toBeNull();
    // Rendering the section and settling the picker must not load descriptions (plan-2446:
    // the tooltip body and its descriptions load on hover/focus only).
    expect(descriptions.finish).toBeNull();
    const label = screen.getByText('Sensor');
    expect(label.tabIndex).toBe(0);
    // Start at the section heading and reach the description using browser keyboard events.
    act(() => { screen.getByRole('button', { name: componentType }).focus(); });
    await userEvent.tab();
    expect(document.activeElement).toBe(label);
    // Focus loads the tooltip body, which requests the descriptions (real timers: polling accepted).
    await waitFor(() => expect(descriptions.finish).toBeTypeOf('function'));
    await act(async () => { descriptions.finish!(); });
    const tooltip = await screen.findByRole('tooltip');
    await waitFor(() => expect(tooltip.textContent).toBe('Sensor — Sensor to wait for.'));
    expect(document.activeElement).toBe(label);
    expect(label.getAttribute('aria-describedby')).toBe(tooltip.id);
    view.unmount();
    expect(descriptions.listeners.size).toBe(0);
  });
});
