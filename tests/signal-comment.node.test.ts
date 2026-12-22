// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect } from 'vitest';
import { signalCommentPrefix, signalCommentRefusal } from '../src/core/engine/rv-signal-comment';

describe('address ownership', () => {
  it.each(['M12.3', ' %I0.2 · Auto', '%QW8 Speed', 'DB3.DBX10.7|Stop', '%DB1.DBD8: Limit', 'MW4 - Setpoint',
    'D100', 'HR40001 Write', '0:BOOL Enable', 'ns=2;i=5 Valve'])(
    'rejects new %s but permits existing bytes', text => {
      expect(signalCommentRefusal(text)).toContain('CONNECT');
      expect(signalCommentRefusal(text, text)).toBeUndefined();
    },
  );
  it.each(['M12.30', 'Speed at %QW8', 'Motor1', '96.0', 'DOut 20', '', undefined])(
    'leaves ordinary text %s alone', text => expect(signalCommentRefusal(text)).toBeUndefined(),
  );
  it('splits only the leading token', () => {
    expect(signalCommentPrefix('  %Q0.1 · Start · Station 1')).toEqual({ address: '%Q0.1', text: 'Start · Station 1' });
    expect(signalCommentPrefix('M12.3')).toEqual({ address: 'M12.3', text: '' });
  });
});
