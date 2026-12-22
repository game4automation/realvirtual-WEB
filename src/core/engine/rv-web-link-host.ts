// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { openPlainResolvedLink, type LinkFileSource, type MetadataLinkTarget } from './rv-link-target';

/** Narrow host seam also used by non-viewer hosts and lifecycle tests. */
export interface WebLinkHost {
  source(): LinkFileSource | null | undefined;
  open(target: MetadataLinkTarget, title: string): boolean;
  probe?(url: string, init: RequestInit): Promise<Pick<Response, 'status' | 'ok' | 'headers'>>;
}

/** Embed hosts may supply project files without installing the full viewer's UI. */
export function createPlainWebLinkHost(source: WebLinkHost['source'] = () => null): WebLinkHost {
  return { source, open: openPlainResolvedLink };
}

let host: WebLinkHost = createPlainWebLinkHost();

/** Install before model load; existing components retain the host that created them. */
export function registerWebLinkHost(next: WebLinkHost): () => void {
  const previous = host;
  host = next;
  return () => { if (host === next) host = previous; };
}

export function getWebLinkHost(): WebLinkHost { return host; }
