// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useState, useSyncExternalStore } from 'react';
import { Switch, Typography } from '@mui/material';
import { useViewer } from '../../../hooks/use-viewer';
import ModelSettingsGroup from '../model-settings/ModelSettingsGroup';
import { getViewLockPolicy, subscribeViewLockPolicy } from '../../rv-view-lock-policy';

import { SettingsSection, FieldRow } from './settings-helpers';
import { getOnlineLibraryAppWideSetting, setOnlineLibraryAppWideSetting, subscribeOnlineLibraryAppWide, isOnlineLibraryAppWideReleased } from '../../library/library-online-app-wide';

/** Loaded on opening Settings > Model; selection never supplies the editing target. */
export default function DocumentSettingsTab() {
  const viewer = useViewer();
  const onlineLibrary = useSyncExternalStore(subscribeOnlineLibraryAppWide, getOnlineLibraryAppWideSetting);
  const policy = useSyncExternalStore(subscribeViewLockPolicy, getViewLockPolicy);
  const [binding, setBinding] = useState(() => ({ root: viewer.currentModelRoot, openId: viewer.documentOpenId }));
  useEffect(() => {
    const loaded = viewer.on('model-loaded', () => setBinding({ root: viewer.currentModelRoot, openId: viewer.documentOpenId }));
    const cleared = viewer.on('model-cleared', () => setBinding({ root: null, openId: viewer.documentOpenId }));
    return () => { loaded(); cleared(); };
  }, [viewer]);
  return <>
    {isOnlineLibraryAppWideReleased() && <SettingsSection id="document-libraries" title="Libraries">
      <FieldRow label="Online library in every project" hint="Offers library.realvirtual.io in all projects in this browser. Nothing is written to project.json.">
        <Switch size="small" slotProps={{ input: { role: 'switch', 'aria-label': 'Online library in every project' } as never }}
          checked={onlineLibrary} onChange={(_, enabled) => setOnlineLibraryAppWideSetting(enabled)} />
      </FieldRow>
    </SettingsSection>}
    {binding.root
    ? <ModelSettingsGroup key={`${binding.openId}:${binding.root.uuid}`} viewer={viewer} root={binding.root}
        readOnly={policy.readOnlyInspector} />
    : <Typography sx={{ px: 1, py: 1, fontSize: 12 }}>Open a model to see its settings.</Typography>}
  </>;
}
