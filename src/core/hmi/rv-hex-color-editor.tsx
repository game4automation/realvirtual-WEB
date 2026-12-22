// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useRef, useState } from 'react';
import { Box, TextField, Typography } from '@mui/material';
import { CODE_SX, DIVIDER, FS, inspectorInputSx } from './shared-sx';

/** Hex string editor with one undoable commit per picker choice or text edit. */
export function HexColorEditor({ value, onChange, disabled, describedBy, ariaLabel }: {
  value: string;
  onChange: (hex: string) => void;
  disabled?: boolean;
  ariaLabel?: string; describedBy?: string;
}) {
  const [draft, setDraft] = useState(value.toUpperCase());
  const ref = useRef<HTMLInputElement | null>(null);
  const dirty = useRef(false);
  const latest = useRef({ value, onChange, disabled });
  latest.current = { value, onChange, disabled };
  useEffect(() => { setDraft(value.toUpperCase()); dirty.current = false; }, [value]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const commit = () => {
      if (latest.current.disabled) return;
      const next = el.value.toUpperCase();
      setDraft(next);
      dirty.current = false;
      if (!latest.current.disabled && next !== latest.current.value.toUpperCase()) latest.current.onChange(next);
    };
    el.addEventListener('change', commit);
    return () => el.removeEventListener('change', commit);
  }, []);
  const commitText = () => {
    if (disabled || !dirty.current) return;
    dirty.current = false;
    if (/^#[0-9a-f]{6}$/i.test(draft)) {
      if (draft !== value.toUpperCase()) onChange(draft);
    } else setDraft(value.toUpperCase());
  };
  const invalid = !/^#[0-9a-f]{6}$/i.test(draft);
  return (
    <Box sx={{ width: '100%' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, width: '100%', minWidth: 0 }}>
        <Box component="input" type="color" ref={ref} disabled={disabled}
          aria-describedby={describedBy} aria-label={ariaLabel ?? 'Colour'}
          value={!invalid ? draft : /^#[0-9a-f]{6}$/i.test(value) ? value : '#000000'}
          onInput={(e: React.FormEvent<HTMLInputElement>) => setDraft(e.currentTarget.value.toUpperCase())}
          sx={{ width: 28, height: 18, flexShrink: 0, p: 0, border: `1px solid ${DIVIDER}`, borderRadius: 0.5,
            bgcolor: 'transparent', cursor: disabled ? 'default' : 'pointer',
            '&::-webkit-color-swatch-wrapper': { p: 0.125 },
            '&::-webkit-color-swatch': { border: 'none', borderRadius: 0.5 } }} />
        <TextField size="small" value={draft} disabled={disabled} error={invalid}
          onChange={(e) => { dirty.current = true; setDraft(e.target.value.toUpperCase()); }}
          onBlur={commitText} onKeyDown={(e) => { if (e.key === 'Enter') commitText(); }}
          slotProps={{ input: { sx: { fontSize: FS.label, ...CODE_SX, height: 18 } },
            htmlInput: { 'aria-describedby': describedBy, 'aria-label': `${ariaLabel ?? 'Colour'} hex` } }}
          sx={{ flex: 1, minWidth: 0, '& .MuiOutlinedInput-root': inspectorInputSx }} />
      </Box>
      {invalid && <Typography role="alert" sx={{ fontSize: FS.micro, color: 'error.main' }}>Enter a color as #RRGGBB.</Typography>}
    </Box>
  );
}

