// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useRef, useState } from 'react';
import { Box, Button, Popover, TextField, Typography } from '@mui/material';
import { parseDecimal } from './rv-number-format';
import type { SignalType, SignalValue } from '../../interfaces/base-industrial-interface';
import type { SignalStore } from '../engine/rv-signal-store';
import { clampText, SIGNAL_TEXT_HARD_LIMIT } from '../engine/rv-signal-text';

/** Shared lazy editor for runtime values. Only text allows an empty draft. */
export function ForceTextPopover({ anchorEl, onClose, value: live, type, store, name, signalName, error, onForce, onRelease }: {
  anchorEl: HTMLElement | null;
  onClose: () => void;
  value?: SignalValue;
  type: SignalType;
  store?: SignalStore | null;
  name?: string;
  signalName: string;
  error?: string;
  onForce: (value: string | number) => Promise<boolean>;
  onRelease: (() => Promise<boolean>) | undefined;
}) {
  const open = anchorEl !== null;
  const [text, setText] = useState('');
  const dirty = useRef(false);
  const current = type === 'text' ? (typeof live === 'string' ? live : '') : (typeof live === 'number' ? live : 0);
  const numeric = typeof current === 'number';
  const intOnly = type === 'int';
  const maxLength = (!numeric && name ? store?.getTextLimit(name) : undefined) ?? SIGNAL_TEXT_HARD_LIMIT;
  useEffect(() => {
    if (!dirty.current) setText(numeric ? String(intOnly ? Math.round(current) : current) : clampText(current, maxLength).value);
  }, [numeric, current, maxLength, intOnly]);
  const value = numeric ? parseDecimal(text) : clampText(text, maxLength).value;
  const submit = async () => {
    if (value !== null && await onForce(intOnly && typeof value === 'number' ? Math.round(value) : value)) onClose();
  };
  return (
    <Popover
      open={open}
      anchorEl={anchorEl}
      onClose={onClose}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
      transformOrigin={{ vertical: 'top', horizontal: 'left' }}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') { e.preventDefault(); onClose(); }
      }}
    >
      <Box role="dialog" aria-label={`Force ${signalName}`} sx={{ display: 'flex', flexDirection: 'column', gap: 0.75, p: 1 }}>
        <Typography variant="caption">Force {signalName}</Typography>
        <TextField
          autoFocus
          label={numeric ? 'Forced value' : 'Text value'}
          type="text"
          size="small"
          value={text}
          onChange={(e) => { dirty.current = true; setText(numeric ? e.target.value : clampText(e.target.value, maxLength).value); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
          }}
          inputProps={numeric ? { inputMode: intOnly ? 'numeric' : 'decimal' } : { inputMode: 'text', maxLength }}
          helperText={error || (!numeric && `${text.length}/${maxLength}`)}
        />
        <Box sx={{ display: 'flex', gap: 0.75 }}>
          <Button size="small" variant="contained" color="warning" disabled={value === null} onClick={submit}>Force</Button>
          {onRelease && <Button size="small" onClick={async () => { if (await onRelease()) onClose(); }}>Release</Button>}
        </Box>
      </Box>
    </Popover>
  );
}

