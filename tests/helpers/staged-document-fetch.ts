// SPDX-License-Identifier: AGPL-3.0-only

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

//! Serve staged document bytes through the live-HTTP seam; storage stubs remain independent.
export function stagedDocumentFetch(dist: () => string | undefined): typeof fetch {
  return async (url) => {
    const root = dist();
    if (!root) throw new Error('Staging fixture has not been created');
    const parts = new URL(String(url)).pathname.split('/').filter(Boolean).map(decodeURIComponent);
    for (let i = 0; i < parts.length; i++) {
      const path = join(root, ...parts.slice(i));
      if (existsSync(path)) return new Response(new Uint8Array(readFileSync(path)));
    }
    return new Response(null, { status: 404 });
  };
}
