// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useSyncExternalStore } from 'react';
import { Button } from '@mui/material';
import type { FieldRendererProps } from './rv-field-renderer-registry';
import { InspectorActionRow, inspectorActionButtonSx } from './rv-inspector-blocks';
import { useCommandView } from './rv-command-view';
import { robotExportWindowFor } from './robot-export-window-store';
import { ACCENT } from './shared-sx';

const noopSubscribe = () => () => {};
const emptySnapshot = () => null;

/** Export options belong to the context window, never to the component inspector. */
export default function RobotProgramExportRow({ nodePath, viewer }: {
  nodePath: string; viewer: FieldRendererProps['viewer'];
}) {
  const store = viewer ? robotExportWindowFor(viewer) : null;
  const open = useSyncExternalStore(store?.subscribe ?? noopSubscribe, store?.getSnapshot ?? emptySnapshot);
  const node = viewer?.registry?.getNode(nodePath);
  const target = node ? viewer?.registry?.getAddressForNode(node) : undefined;
  const view = useCommandView({ id: 'ui.panel.toggle', viewer: viewer ?? undefined,
    args: () => ({ panelId: 'robot-program-export', target }) });
  const active = !!target && open?.pathAddress === target;
  return <InspectorActionRow>
    <Button size="small" variant="outlined" {...view.dataAttrs}
      disabled={!viewer || !target || view.disabled} title={view.reason ?? 'Export robot program'}
      aria-pressed={active} onClick={view.onClick}
      sx={{ ...inspectorActionButtonSx, ...(active ? { color: ACCENT } : {}) }}>
      Export robot program…
    </Button>
  </InspectorActionRow>;
}
