// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import '../core/engine/rv-web-link';
import '../core/hmi/tooltip/WebLinkTooltipContent';
import { registerWebLinkHost } from '../core/engine/rv-web-link-host';
import { getProjectStore } from '../core/project/project-store';
import { openResolvedLink } from '../core/hmi/tooltip/metadata-link-resolver';
import type { RVViewer } from '../core/rv-viewer';

/** Imports install the component and its tooltip only on component demand. */
export function activate(viewer: RVViewer): void {
  registerWebLinkHost({ source: () => getProjectStore().getBackend(), open: (target, title) => openResolvedLink(target, title, viewer) });
}
