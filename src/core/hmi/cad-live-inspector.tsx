// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Button } from '@mui/material';
import type { RVViewer } from '../rv-viewer';
import type { CADLinkCadLive } from '../editor/rv-asset-ops';
import { InspectorRow } from './rv-inspector-row';
import { InspectorSubheader, InspectorActionRow } from './rv-inspector-blocks';
import { useCommandView } from './rv-command-view';
import { ensureSolidCraftCommandsRegistered } from './solidcraft-command-descriptors';

ensureSolidCraftCommandsRegistered();

function Action({ action, viewer, link }: { action: string; viewer: RVViewer | null; link: CADLinkCadLive }) {
  const view = useCommandView({ id: `cadlive.${action}`, viewer: viewer ?? undefined,
    args: () => action === 'connect' ? { source: link.Source, designId: link.DesignId } : {} });
  return <Button size="small" {...view.dataAttrs} disabled={view.disabled} title={view.reason ?? ''}
    onClick={view.onClick}>{action === 'connect' ? 'Connect' : action === 'resync' ? 'Resync' : 'Disconnect'}</Button>;
}

/** Open metadata UI; command implementations remain supplied by the eligible tier. */
export function CadLiveInspector({ link, viewer }: { link: CADLinkCadLive; viewer: RVViewer | null }) {
  return <>
    <InspectorSubheader>CAD Live</InspectorSubheader>
    <InspectorRow label="Source">{link.Source}</InspectorRow>
    <InspectorRow label="DesignName">{link.DesignName}</InspectorRow>
    <InspectorRow label="DesignPath">{link.DesignPath ?? 'Unsaved'}</InspectorRow>
    <InspectorActionRow>
      {['connect', 'resync', 'disconnect'].map((action) => <Action key={action} action={action} viewer={viewer} link={link} />)}
    </InspectorActionRow>
  </>;
}
