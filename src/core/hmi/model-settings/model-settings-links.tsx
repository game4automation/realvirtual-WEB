// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useState, useSyncExternalStore } from 'react';
import { Box, Button, Typography } from '@mui/material';
import type { RVViewer } from '../../rv-viewer';
import { useCommandView } from '../rv-command-view';
import { commandRegistry } from '../rv-command-registry';
import { navigateToRef } from '../rv-reference-display';
import { openAddLibraryDialog } from '../projects/projects-dashboard-store';
import { InspectorSubheader, inspectorActionButtonSx } from '../rv-inspector-blocks';
import { ACCENT, FS } from '../shared-sx';

export const settingsButtonSx = { ...inspectorActionButtonSx,
  '&:focus-visible': { outline: `2px solid ${ACCENT}`, outlineOffset: 2 } };

/** Views share command enablement; asynchronous refusals remain beside their trigger. */
export function SettingsCommandButton({ viewer, command, args, children, name, isCurrent }: {
  viewer: RVViewer; command: string; args: Record<string, unknown>; children: React.ReactNode;
  name?: string; isCurrent: () => boolean;
}) {
  const [error, setError] = useState<string>();
  const view = useCommandView({ id: command, viewer, args: () => args, invoke: () => {
    if (!isCurrent()) return;
    setError(undefined);
    void commandRegistry.execute<{ error?: string; reason?: string }>(command, args, {
      origin: 'ui', viewer, isCurrent,
    }).then(result => {
      if (isCurrent()) setError(result.ok ? result.value?.error ?? result.value?.reason : result.reason);
    }).catch(error => { if (isCurrent()) setError(String(error)); });
  } });
  return <Box sx={{ display: 'inline-block' }}>
    <Button size="small" sx={settingsButtonSx} aria-label={name} disabled={view.disabled}
      title={view.reason ?? undefined} onClick={view.onClick} {...view.dataAttrs}>{children}</Button>
    {error && <Typography role="alert" sx={{ fontSize: FS.micro }}>{error}</Typography>}
  </Box>;
}

export function OperatorPanelLinks({ viewer, isCurrent }: { viewer: RVViewer; isCurrent: () => boolean }) {
  const panels = useSyncExternalStore(viewer.webOperatorPanels.subscribe, viewer.webOperatorPanels.getEntries);
  return <Box data-model-settings-entry="operator-panels">
    <InspectorSubheader>Operator panels ({panels.length})</InspectorSubheader>
    {panels.length === 0 && <Typography sx={{ px: 1, fontSize: FS.label }}>No operator panels in this model.</Typography>}
    {panels.map(panel => {
      const address = viewer.registry?.getAddressForNode(panel.component.node);
      return <Box key={panel.nodePath} sx={{ px: 1, py: 0.5 }}>
        <Typography sx={{ fontSize: FS.label }}>{panel.title}</Typography>
        <Typography sx={{ fontSize: FS.micro }}>{panel.nodePath}</Typography>
        {address && <SettingsCommandButton viewer={viewer} command="ui.panel.open"
          args={{ panelId: 'operator-panel', target: address }} isCurrent={isCurrent}
          name={`Open ${panel.title}`}>Open</SettingsCommandButton>}
        <Button size="small" sx={settingsButtonSx} aria-label={`Select ${panel.title}`}
          onClick={() => { if (isCurrent()) navigateToRef(viewer, panel.nodePath); }}>Select</Button>
      </Box>;
    })}
  </Box>;
}

export function ProjectLibrariesLink() {
  return <Box sx={{ px: 1, py: 0.5 }}>
    <Typography sx={{ fontSize: FS.micro }}>Project setting</Typography>
    <Button size="small" sx={settingsButtonSx} onClick={openAddLibraryDialog}>Manage project libraries…</Button>
  </Box>;
}
