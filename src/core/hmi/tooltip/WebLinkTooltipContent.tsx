// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Typography } from '@mui/material';
import { classifyWebLinkUrl } from '../../engine/rv-web-link-url';
import { FS, INK_HIGH, INK_LOW, INK_MID } from '../shared-sx';
import { tooltipRegistry, type TooltipContentProps } from './tooltip-registry';

export function WebLinkTooltipContent({ data }: TooltipContentProps) {
  const label = typeof data.label === 'string' ? data.label : '';
  const url = typeof data.url === 'string' ? data.url : '';
  const kind = classifyWebLinkUrl(url);
  const valid = kind === 'web' || kind === 'relative';
  return <>
    {label && <Typography sx={{ color: INK_HIGH, fontSize: FS.body, fontWeight: 600 }}>{label}</Typography>}
    <Typography title={valid ? url : undefined} sx={{ color: INK_MID, fontSize: FS.label, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
      {valid ? url : 'No valid link'}
    </Typography>
    {valid && <Typography sx={{ color: INK_LOW, fontSize: FS.micro }}>Opens in a new tab</Typography>}
  </>;
}

tooltipRegistry.register({ contentType: 'web-link', component: WebLinkTooltipContent });
tooltipRegistry.registerDataResolver('web-link', (node, viewer) => {
  const extras = node.userData.realvirtual as Record<string, unknown> | undefined;
  const key = Object.keys(extras ?? {}).find(k => /^WebLink(?:_\d+)?$/.test(k));
  const config = key ? extras?.[key] as { Url?: string; Label?: string } | undefined : undefined;
  return config ? { type: 'web-link', nodePath: viewer.registry?.getPathForNode(node) ?? '', url: config.Url ?? '', label: config.Label ?? '' } : null;
});
