// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Box, Select, MenuItem, Typography, Button } from '@mui/material';
import { ERROR, FS, inspectorInputSx } from './shared-sx';

/** Blocking validation shared by list inputs and their commit handlers. */
export function stringListRefusal(value: unknown, options: readonly string[]): string | null {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) return 'Choose a list of known values.';
  const unknown = value.filter(item => !options.includes(item));
  return unknown.length ? `Unknown values: ${unknown.join(', ')}` : null;
}

/** Standard constrained string-list editor. Stored unknown values remain visible. */
export function StringListEditor({ value, options, onChange, disabled, ariaLabel }: {
  value: unknown;
  options: readonly string[];
  onChange: (value: string[]) => void;
  disabled?: boolean;
  ariaLabel: string;
}) {
  const selected = Array.isArray(value) && value.every(item => typeof item === 'string') ? value as string[] : [];
  const error = stringListRefusal(value, options);
  const choices = [...new Set([...selected, ...options])];
  return <Box sx={{ width: '100%' }}>
    <Select<string[]> multiple size="small" displayEmpty value={selected} disabled={disabled}
      inputProps={{ 'aria-label': ariaLabel }}
      renderValue={items => items.length ? items.join(', ') : 'None'}
      onChange={event => {
        const next = event.target.value;
        if (!disabled && !stringListRefusal(next, options)) onChange(next as string[]);
      }}
      sx={{ width: '100%', fontSize: FS.label, ...inspectorInputSx }}>
      {choices.map(option => <MenuItem key={option} value={option}
        sx={{ fontSize: FS.label }}>{option}</MenuItem>)}
    </Select>
    {error && <Typography role="alert" sx={{ fontSize: FS.label, color: ERROR }}>
      {error}{!Array.isArray(value) && ` (${JSON.stringify(value)})`}
    </Typography>}
    {error && <Button size="small" disabled={disabled} aria-label={`Clear ${ariaLabel}`}
      onClick={() => { if (!disabled) onChange([]); }} sx={{ fontSize: FS.label }}>Clear</Button>}
  </Box>;
}

