// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { PLCSignalSections } from '../src/core/hmi/rv-plc-signal-inspector';
import { clearAllProblems } from '../src/core/hmi/problems-store';
import type { RvAssetOp } from '../src/core/ops/rv-unified-ops';
import { fwd, head, inv, makeSyncFixture, node, plc, type SyncFixture } from './helpers/signal-sync-fixture';

const PATH = 'Asset/Station1/Start';
const TYPES = ['PLCInputBool', 'PLCOutputBool', 'PLCInputInt', 'PLCOutputInt',
  'PLCInputFloat', 'PLCOutputFloat', 'PLCInputText', 'PLCOutputText'];

function fixture(componentType: string, global = false) {
  return makeSyncFixture(root => node('Start', node('Station1', root, { LayoutObject: {} }),
    plc(componentType, 'Start', { Global: global })));
}

function card(f: SyncFixture, componentType = 'PLCOutputBool', readOnlyLive = false) {
  return <ComponentSection nodePath={PATH} componentType={componentType}
    data={f.root.getObjectByName('Start')!.userData.realvirtual[componentType]}
    overriddenFields={new Set()} consumedOnly={false} signalValue="false"
    onFieldEdit={vi.fn()} onFieldReset={vi.fn()} onResetComponent={vi.fn()}
    viewer={f.viewer} signalStore={f.store} readOnlyLive={readOnlyLive} />;
}

function expectGlobalRow(gate: boolean) {
  expect(screen.queryAllByText('Global')).toHaveLength(gate ? 1 : 0);
  if (!gate) expect(screen.queryByRole('checkbox', { name: /Global/ })).toBeNull();
}

function expectRuntimeName(expected: string, gate: boolean) {
  const label = screen.queryByText('Runtime name');
  if (!gate) { expect(label).toBeNull(); return; }
  const row = label!.closest('.rv-inspector-row') as HTMLElement;
  expect(within(row).getByText(expected).getAttribute('aria-readonly')).toBe('true');
  expect(row.querySelector('input,textarea,button,[contenteditable="true"]')).toBeNull();
  expect(screen.getAllByText('Runtime name')).toHaveLength(1);
}

for (const gate of [false, true]) describe(`PLC signal runtime name inspector: gate ${gate}`, () => {
  beforeEach(() => {
    vi.stubGlobal('__RV_RELEASED_GATES__', gate ? ['signals.placementLocal'] : []);
    clearAllProblems();
  });
  afterEach(() => { cleanup(); clearAllProblems(); vi.unstubAllGlobals(); });

  it.each(TYPES)('gates the runtime name and Global row for %s', componentType => {
    const f = fixture(componentType);
    render(card(f, componentType));
    const registered = gate ? 'Station1.Start' : 'Start';
    expect(f.store.exactNameForPath(PATH)).toBe(registered);
    expectRuntimeName(registered, gate);
    const symbol = screen.getByText('Symbol').closest('.rv-inspector-row')!;
    expect(within(symbol as HTMLElement).getByText('Start')).toBeTruthy();
    expect(symbol.nextElementSibling?.textContent).toContain(gate ? 'Runtime name' : 'Type');
    expectGlobalRow(gate);
  });

  it.each(TYPES)('hides stored Global values in read-only sections for %s', componentType => {
    const f = fixture(componentType, true);
    render(card(f, componentType, true));
    expectGlobalRow(false);
    expectRuntimeName('Start', false);
    expect(f.root.getObjectByName('Start')!.userData.realvirtual[componentType].Global).toBe(true);
  });

  it.each([false, true])('keeps the registered name after toggling Global=%s, undo and redo until reload', async initial => {
    const f = fixture('PLCOutputBool', initial);
    const view = render(card(f));
    const original = gate && !initial ? 'Station1.Start' : 'Start';
    const afterReload = gate && initial ? 'Station1.Start' : 'Start';
    const op: RvAssetOp = {
      ...head(), kind: 'setField', nodePath: PATH, componentType: 'PLCOutputBool',
      fieldName: 'Global', value: !initial, prev: initial,
    };
    expectRuntimeName(original, gate);
    await fwd(f, op);
    view.rerender(card(f));
    expectRuntimeName(original, gate);
    await inv(f, op);
    view.rerender(card(f));
    expectRuntimeName(original, gate);
    await fwd(f, op);
    view.rerender(card(f));
    expectRuntimeName(original, gate);
    expectGlobalRow(gate);

    // Re-register the persisted field as a fresh model load would.
    const persisted = f.root.getObjectByName('Start')!.userData.realvirtual.PLCOutputBool;
    expect(persisted.Global).toBe(!initial);
    const reloaded = fixture('PLCOutputBool', persisted.Global);
    expect(reloaded.store.exactNameForPath(PATH)).toBe(afterReload);
    view.rerender(card(reloaded));
    expectRuntimeName(afterReload, gate);
  });

  it('uses the same row in the full signal sections', () => {
    const f = fixture('PLCOutputBool');
    render(<PLCSignalSections viewer={f.viewer} nodePath={PATH} componentType="PLCOutputBool"
      data={f.root.getObjectByName('Start')!.userData.realvirtual.PLCOutputBool} />);
    expectRuntimeName(gate ? 'Station1.Start' : 'Start', gate);
    expect(screen.getByTestId('rv-signal-name').textContent).toBe('Start');
    expectGlobalRow(gate);
  });

  it('retains the local-symbol fallback when no scene signal is registered', () => {
    render(<ComponentSection nodePath={PATH} componentType="PLCOutputBool" data={{ Name: 'Start' }}
      overriddenFields={new Set()} consumedOnly={false} signalValue="false"
      onFieldEdit={vi.fn()} onFieldReset={vi.fn()} onResetComponent={vi.fn()}
      viewer={null} signalStore={null} />);
    expectRuntimeName('Start', gate);
  });
});
