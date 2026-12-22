// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useSyncExternalStore } from 'react';
import { Switch } from '@mui/material';
import { FieldRow, SettingsSection } from '../hmi/settings/settings-helpers';
import {
  SHARE_ADMIN_HINT, SHARE_SETTING_LABEL, setShareEnabled, shareSettingState, subscribeShareSetting,
} from './rv-share-setting';

export function SharingSettingsTab() {
  const { enabled, locked } = useSyncExternalStore(subscribeShareSetting, shareSettingState, shareSettingState);
  return <SettingsSection id="sharing" title="Sharing">
    <FieldRow label={SHARE_SETTING_LABEL} hint={locked ? SHARE_ADMIN_HINT
      : "Shows the Share button. Shared models are uploaded to realvirtual's share service; you confirm the terms each time."}>
      <Switch size="small" checked={enabled} disabled={locked}
        slotProps={{ input: { 'aria-label': SHARE_SETTING_LABEL } as never }}
        onChange={(_event, checked) => setShareEnabled(checked)} />
    </FieldRow>
  </SettingsSection>;
}
