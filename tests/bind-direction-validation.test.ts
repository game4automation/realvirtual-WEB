// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { slotAcceptsSignal, slotRejectReason, dropRejectText } from '../src/plugins/signal-bind/drop-accept';

describe('binding direction validation', () => {
  it.each(['bool', 'int', 'float'] as const)('rejects text on a %s slot and the reverse with an explicit message', (type) => {
    const payload = { plcType: 'PLCOutputText', direction: 'output' as const, origin: 'connect' as const, interfaceId: 'plc' };
    const numeric = { type, direction: 'plcOutput' as const };
    const reason = slotRejectReason(numeric, payload);
    expect(reason).toEqual({ kind: 'type', expected: type, got: 'text' });
    expect(dropRejectText(reason!)).toContain('signal is Text');
    const plcType = `PLCOutput${type === 'bool' ? 'Bool' : type === 'int' ? 'Int' : 'Float'}`;
    const reverse = slotRejectReason({ type: 'text', direction: 'plcOutput' }, { ...payload, plcType });
    expect(reverse).toEqual({ kind: 'type', expected: 'text', got: type });
    expect(dropRejectText(reverse!)).toContain('slot expects Text');
  });

  it('accepts matching text kinds and rejects PLCOutputText on text feedback', () => {
    const payload = { plcType: 'PLCOutputText', direction: 'output' as const, origin: 'connect' as const, interfaceId: 'plc' };
    expect(slotAcceptsSignal({ type: 'text', direction: 'plcOutput' }, payload)).toBe(true);
    const reason = slotRejectReason({ type: 'text', direction: 'plcInput' }, payload);
    expect(reason).toEqual({ kind: 'direction', expected: 'plcInput' });
    expect(dropRejectText(reason!)).toContain('PLC input');
    expect(slotAcceptsSignal({ type: 'text', direction: 'plcInput' }, { ...payload, plcType: 'PLCInputText', direction: 'input' })).toBe(true);
  });

  it('accepts PLC outputs only for controls and PLC inputs only for feedback', () => {
    const control = { type: 'bool' as const, direction: 'plcOutput' as const };
    const feedback = { type: 'bool' as const, direction: 'plcInput' as const };
    expect(slotAcceptsSignal(control, { plcType: 'PLCOutputBool', direction: 'output', origin: 'connect', interfaceId: 'i1' })).toBe(true);
    expect(slotAcceptsSignal(control, { plcType: 'PLCInputBool', direction: 'input', origin: 'connect', interfaceId: 'i1' })).toBe(false);
    expect(slotAcceptsSignal(feedback, { plcType: 'PLCInputBool', direction: 'input', origin: 'connect', interfaceId: 'i1' })).toBe(true);
    expect(slotAcceptsSignal(feedback, { plcType: 'PLCOutputBool', direction: 'output', origin: 'connect', interfaceId: 'i1' })).toBe(false);
  });
});

describe('plant internal bind validation', () => {
  it('refuses external coupling but accepts the model signal on Enable', () => {
    const slot = { type: 'bool' as const, direction: 'plcOutput' as const };
    const payload = { plcType: 'PLCOutputBool', direction: 'output' as const, origin: 'connect' as const, interfaceId: 'external', plantInternalWriter: 'Safety/Enable' };
    const reason = slotRejectReason(slot, payload);
    expect(reason).toEqual({ kind: 'plant-internal', writer: 'Safety/Enable' });
    expect(dropRejectText(reason!)).toContain('Safety/Enable');
    expect(slotRejectReason(slot, { ...payload, origin: 'internal', interfaceId: undefined })).toBeNull();
  });
});
