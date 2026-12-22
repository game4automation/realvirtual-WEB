// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Model fields stay visible even when empty. The picker still reads the shared signal metadata. */

import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Object3D } from 'three';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { registerSignal } from '../src/core/engine/rv-signal-construction';
import { collectInternalSignals } from '../src/plugins/signal-bind/slot-row-models';

afterEach(() => cleanup());

const COMMENT = 'Conveyor motor run command from the line PLC';

/** A store carrying one signal registered exactly the way the loader does it. */
function storeWithSignal(name: string, comment?: string) {
  const store = new SignalStore();
  const registry = new NodeRegistry();
  const node = new Object3D();
  node.name = name;
  registerSignal(
    node,
    'PLCOutputBool',
    { Name: name, Status: { Value: false }, ...(comment ? { Comment: comment } : {}) },
    `Cell/Signals/${name}`,
    store,
    registry,
  );
  return store;
}

function renderSignalCard(store: SignalStore | null, name: string, model: Record<string, string> = {},
  onFieldEdit: (field: string, value: unknown) => void = () => {}) {
  return render(
    <ComponentSection
      nodePath={`Cell/Signals/${name}`}
      componentType="PLCOutputBool"
      data={{ Name: name, Status: { Value: false }, ...model }}
      overriddenFields={new Set()}
      consumedOnly={false}
      signalValue="false"
      onFieldEdit={onFieldEdit}
      onFieldReset={() => {}}
      onResetComponent={() => {}}
      viewer={null}
      signalStore={store}
    />,
  );
}

// ── Part 1: baseline — what the comment pipeline ALREADY does ─────────────

describe('signal comment baseline (pre-existing pipeline)', () => {
  it('registerSignal indexes the rv_extras Comment on the store', () => {
    const store = storeWithSignal('Motor.Run', COMMENT);
    expect(store.getSignalMeta('Motor.Run')?.comment).toBe(COMMENT);
  });

  it('a signal without a Comment gets no comment metadata (not an empty string)', () => {
    const store = storeWithSignal('Motor.Stop');
    expect(store.getSignalMeta('Motor.Stop')?.comment).toBeUndefined();
  });

  it('the picker source list already carries the comment as its subtitle', () => {
    const store = storeWithSignal('Motor.Run', COMMENT);
    const picked = collectInternalSignals(store).find((s) => s.name === 'Motor.Run');
    expect(picked?.comment).toBe(COMMENT);
  });
});

describe('Inspector signal card', () => {
  it('keeps the authored comment separate from the PLC text used in the picker', () => {
    const store = storeWithSignal('Motor.Run', COMMENT);
    store.setSignalMeta('Motor.Run', { comment: 'Controller' });
    renderSignalCard(store, 'Motor.Run', { Comment: COMMENT });
    expect(screen.getByText('Comment')).toBeTruthy();
    const comment = screen.getByRole('textbox', { name: 'Comment' });
    expect(comment).toBeInstanceOf(HTMLTextAreaElement);
    expect((comment as HTMLTextAreaElement).value).toBe(COMMENT);
    expect(collectInternalSignals(store).find(s => s.name === 'Motor.Run')?.comment).toBe('Controller');
  });

  it('keeps every model property visible when empty and never seeds it from CONNECT', () => {
    const store = storeWithSignal('Motor.Stop');
    store.setSignalMeta('Motor.Stop', { comment: 'Controller', unit: 'source', originDataType: 'BOOL' });
    renderSignalCard(store, 'Motor.Stop');
    for (const label of ['Symbol', 'Type', 'Comment', 'Unit', 'Format', 'PLC data type']) {
      expect(screen.getAllByText(label)).toHaveLength(1);
    }
    for (const name of ['Comment', 'Unit', 'Format', 'OriginDataType']) {
      expect((screen.getByRole('textbox', { name }) as HTMLInputElement | HTMLTextAreaElement).value).toBe('');
    }
  });

  it.each(['PLCInputBool', 'PLCOutputBool', 'PLCInputFloat', 'PLCOutputFloat',
    'PLCInputInt', 'PLCOutputInt', 'PLCInputText', 'PLCOutputText'])('shows the full %s comment and hides authoring fields in read-only mode', componentType => {
    render(<ComponentSection nodePath="Cell/Signals/Run" componentType={componentType}
      data={{ Name: 'Run', Comment: COMMENT, Unit: 'rpm', Format: '0.00' }}
      overriddenFields={new Set()} consumedOnly={false} readOnlyLive
      onFieldEdit={() => { throw new Error('Read-only signal changed'); }}
      onFieldReset={() => {}} onResetComponent={() => {}} viewer={null} signalStore={null} />);
    expect(screen.getByText('Comment')).toBeTruthy();
    expect(screen.getByText(COMMENT)).toBeTruthy();
    for (const text of ['Unit', 'rpm', 'Format', '0.00', 'PLC data type', 'Value']) {
      expect(screen.queryByText(text)).toBeNull();
    }
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByTestId('rv-signal-rename-open')).toBeNull();
  });

  it('clears only the model comment and preserves the unit and reserved format', async () => {
    const store = storeWithSignal('Motor.Run', COMMENT);
    store.setSignalMeta('Motor.Run', { comment: 'Controller' });
    const edits: [string, unknown][] = [];
    renderSignalCard(store, 'Motor.Run', { Comment: COMMENT, Unit: 'rpm', Format: '0.00' },
      (field, value) => { edits.push([field, value]); });
    const input = screen.getByRole('textbox', { name: 'Comment' }) as HTMLTextAreaElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    await waitFor(() => expect(edits).toEqual([['Comment', '']]));
    expect(screen.getByDisplayValue('rpm')).toBeTruthy();
    expect(screen.getByDisplayValue('0.00')).toBeTruthy();
    expect(store.getSignalMeta('Motor.Run')?.comment).toBe('Controller');
  });

  it('reads the extras without a store and commits edits and clears through the inspector', async () => {
    const edits: [string, unknown][] = [];
    renderSignalCard(null, 'Motor.Run', { Comment: 'extras-only text' },
      (field, value) => { edits.push([field, value]); });
    const comment = screen.getByRole('textbox', { name: 'Comment' }) as HTMLTextAreaElement;
    expect(comment.value).toBe('extras-only text');
    await waitFor(() => expect(comment.disabled).toBe(false));
    const changes = [['Comment', ''], ['Unit', 'rpm'], ['Format', '0.00'], ['OriginDataType', 'BOOL']];
    for (const [name, value] of changes) {
      const field = screen.getByRole('textbox', { name });
      fireEvent.change(field, { target: { value } });
      fireEvent.blur(field);
      await waitFor(() => expect(edits).toContainEqual([name, value]));
    }
    expect(edits).toEqual(changes);
  });
});
