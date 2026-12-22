// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import { TextField } from '@mui/material';
import { parseDecimal, formatDecimal } from '../../rv-number-format';


// ── plan-540 field blocks (robot and controller ports of the Unity interfaces) ──

/**
 * Decimal input for a fractional setting (frequency, velocity, timeout in seconds). Keeps the typed
 * draft so `0.` or `1,` can be finished, commits every complete value parsed with `parseDecimal`
 * (comma and dot both decimal) and restores the last committed value on blur.
 */
export function DecimalTextField({
  label,
  value,
  onCommit,
  sx,
  validate,
  validationText,
}: {
  label: string;
  value: number;
  onCommit: (value: number) => void;
  sx?: Record<string, unknown>;
  validate?: (value: number) => boolean;
  validationText?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <TextField
      size="small" label={label}
      value={draft ?? formatDecimal(value)}
      error={draft !== null && validate !== undefined && (parseDecimal(draft) === null || !validate(parseDecimal(draft)!))}
      helperText={draft !== null && validate !== undefined && (parseDecimal(draft) === null || !validate(parseDecimal(draft)!)) ? validationText : undefined}
      inputProps={{ inputMode: 'decimal' }}
      onChange={(e) => {
        setDraft(e.target.value);
        const parsed = parseDecimal(e.target.value);
        if (parsed !== null && (!validate || validate(parsed))) onCommit(parsed);
      }}
      onBlur={() => setDraft(null)}
      sx={sx}
    />
  );
}

/** Comma-separated list field → trimmed, non-empty entries (Keba / PLCSIM pattern). */
export function splitList(text: string): string[] {
  return text.split(',').map(s => s.trim()).filter(Boolean);
}
