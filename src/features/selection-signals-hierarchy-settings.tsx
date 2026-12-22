// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { SignalsModeSelect } from './selection-signals-mode';
import { useState } from 'react';
import { Switch } from '@mui/material';
import { isReleased } from '../core/rv-release-gate';
import { readLocalStorage, writeLocalStorage } from '../core/hmi/rv-storage-keys';
import { HIERARCHY_OPEN_ON_3D_CLICK_KEY } from './selection-signals.keys';
import { FieldRow, SettingsSection } from '../core/hmi/settings/settings-helpers';

/** Viewer preference, surfaced in Settings > Visual > Hierarchy. */
export function SelectionSignalsHierarchySettings() {
  const [openOnClick, setOpenOnClick] = useState(() => readLocalStorage(HIERARCHY_OPEN_ON_3D_CLICK_KEY) === 'true');
  if (!isReleased('hierarchy.selectionSignals')) return null;
  return <SettingsSection id="visual-hierarchy" title="Hierarchy">
    <FieldRow label="Signals mode"><SignalsModeSelect /></FieldRow>
    <FieldRow label="Open hierarchy on 3D click">
      <Switch size="small" checked={openOnClick}
        slotProps={{ input: { role: 'switch', 'aria-label': 'Open hierarchy on 3D click' } }}
        onChange={(_, checked) => {
          setOpenOnClick(checked);
          writeLocalStorage(HIERARCHY_OPEN_ON_3D_CLICK_KEY, String(checked));
        }} />
    </FieldRow>
  </SettingsSection>;
}
