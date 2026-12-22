// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { registerInspectorFieldWriter, getInspectorFieldWriter, subscribeInspectorFieldWriters } from '../src/core/hmi/rv-inspector-field-writer-registry';
import { fieldWriteCommandOf, fieldWriteRefusalOf, registerFieldWriteCommand } from '../src/core/engine/rv-component-registry';
import type { RVViewer } from '../src/core/rv-viewer';

const disposers: Array<() => void> = [];
afterEach(() => disposers.splice(0).reverse().forEach(off => off()));
const context = () => ({ viewer: {} as RVViewer, node: new Object3D(), nodePath: 'Cell/Point' });

describe('generic inspector field writers (plan-2665 P1)', () => {
  it('releases conditional write ownership without removing a replacement owner', () => {
    let enabled = false;
    const old = registerFieldWriteCommand('ConditionalWriter', 'Global', 'test.old', () => enabled);
    expect(fieldWriteRefusalOf('ConditionalWriter', 'Global')).toBeUndefined();
    enabled = true;
    expect(fieldWriteCommandOf('ConditionalWriter', 'Global')).toBe('test.old');
    const current = registerFieldWriteCommand('ConditionalWriter', 'Global', 'test.new', () => enabled);
    old();
    expect(fieldWriteCommandOf('ConditionalWriter', 'Global')).toBe('test.new');
    current();
    expect(fieldWriteRefusalOf('ConditionalWriter', 'Global')).toBeUndefined();
  });
  it('has no generic write fallback for an owned field without an adapter', () => {
    registerFieldWriteCommand('WriterRegistryTest', 'Owned', 'test.owner');
    expect(fieldWriteCommandOf('WriterRegistryTest', 'Owned')).toBe('test.owner');
    expect(getInspectorFieldWriter('WriterRegistryTest', 'Owned', context())).toBeUndefined();
  });
  it('resolves only the registered component and field and captures row identity in the argument adapter', () => {
    const a = context(), b = context();
    disposers.push(registerInspectorFieldWriter('WriterRegistryTest', 'Value', at => ({
      command: 'test.owner', args: value => ({ target: at.nodePath, value }),
    })));
    expect(getInspectorFieldWriter('Other', 'Value', a)).toBeUndefined();
    expect(getInspectorFieldWriter('WriterRegistryTest', 'Other', a)).toBeUndefined();
    const writer = getInspectorFieldWriter('WriterRegistryTest', 'Value', a)!;
    b.nodePath = 'Cell/Other';
    expect(writer.command).toBe('test.owner');
    expect(writer.args!('')).toEqual({ target: 'Cell/Point', value: '' });
    expect(writer.args!('P_Home')).toEqual({ target: 'Cell/Point', value: 'P_Home' });
    expect(getInspectorFieldWriter('WriterRegistryTest', 'Value', b)!.args!('P_Other'))
      .toEqual({ target: 'Cell/Other', value: 'P_Other' });
  });
  it('notifies subscribers on registration and disposal and supports idempotent disposal', () => {
    const listener = vi.fn(); disposers.push(subscribeInspectorFieldWriters(listener));
    const off = registerInspectorFieldWriter('WriterRegistryTest', 'Transient', () => ({ command: 'test.owner', args: value => ({ value }) }));
    disposers.push(off);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getInspectorFieldWriter('WriterRegistryTest', 'Transient', context())).toBeDefined();
    off();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(getInspectorFieldWriter('WriterRegistryTest', 'Transient', context())).toBeUndefined();
    off(); expect(listener).toHaveBeenCalledTimes(2);
  });
  it('an old disposer cannot unregister a replacement adapter', () => {
    const old = registerInspectorFieldWriter('WriterRegistryTest', 'Replacement', () => ({ command: 'test.old', args: value => ({ value }) }));
    disposers.push(old);
    disposers.push(registerInspectorFieldWriter('WriterRegistryTest', 'Replacement', () => ({ command: 'test.new', args: value => ({ value }) })));
    old();
    expect(getInspectorFieldWriter('WriterRegistryTest', 'Replacement', context())!.command).toBe('test.new');
  });
});
