// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { shareTierPolicy } from './rv-share-policy';

/** Decide routing before any document creation or mode boot; never edit the URL. */
export function effectiveShareBootParams(params: URLSearchParams, tier?: string, viewerRegistered = true): URLSearchParams {
  const effective = new URLSearchParams(params);
  if (!params.get('glb')) return effective;
  effective.delete('doc');
  effective.delete('scene');
  effective.delete('scripts');
  if (viewerRegistered && shareTierPolicy(tier).viewerLock) effective.set('mode', 'viewer');
  return effective;
}
