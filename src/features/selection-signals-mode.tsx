// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Ref } from 'react';
import { MenuItem, Select } from '@mui/material';
import { FS } from '../core/hmi/shared-sx';
import { useOptionalViewer } from '../hooks/use-viewer';
import { modes, setSignalsMode, useSignalsMode } from './selection-signals-preferences';

export function SignalsModeSelect({ onOff, inputRef }: { onOff?: () => void; inputRef?: Ref<HTMLInputElement> }) {
  const mode = useSignalsMode();
  const viewer = useOptionalViewer();
  return <Select size="small" value={mode} inputRef={inputRef} inputProps={{ 'aria-label': 'Signals mode' }}
    onChange={event => {
      const next = event.target.value;
      if (next === 'Off') onOff?.();
      void setSignalsMode(viewer ?? undefined, next);
    }}
    sx={{ flexShrink: 0, fontSize: FS.label, '& .MuiSelect-select': { py: 0.25, pl: 0.75 } }}>
    {modes.map(value => <MenuItem key={value} value={value} sx={{ fontSize: FS.label }}>{value}</MenuItem>)}
  </Select>;
}
