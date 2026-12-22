// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export interface ShareTierPolicy {
  viewerLock: boolean;
  demoNotice: boolean;
  branding: boolean;
}

/** Own URLs and older resolvers have no tier: they receive the demo policy. */
export function shareTierPolicy(tier: string = 'demo'): ShareTierPolicy {
  const demo = tier === 'demo';
  return { viewerLock: demo, demoNotice: demo, branding: demo };
}
