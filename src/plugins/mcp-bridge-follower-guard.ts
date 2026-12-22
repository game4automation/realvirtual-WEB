// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { isFollowerBoot } from '../core/engine/rv-follower-flag';

/** plan-2383: follower tabs keep the CONNECT channel, but expose no viewer tools. */
export const FOLLOWER_MODE_PREFIX = 'FOLLOWER_MODE:';
export const FOLLOWER_MODE_MESSAGE =
  `${FOLLOWER_MODE_PREFIX} Viewer tools are unavailable in follower mode.`;

export const mcpBridgeFollowerGuard = {
  viewerToolRefusal(): string | undefined {
    if (isFollowerBoot()) return FOLLOWER_MODE_MESSAGE;
    return undefined;
  },

  channelOverride(readMarkerCookie: () => boolean): boolean | undefined {
    // A follower retains only the channel of its CONNECT-served page; _wantsChannel
    // requires the marker cookie even for explicit holders and saved AI-on (plan-2383).
    if (isFollowerBoot()) return readMarkerCookie();
    return undefined;
  },

  allowsPinnedPort(): boolean {
    // The follower channel belongs to the CONNECT serving this page, even with a saved pinned port.
    return !isFollowerBoot();
  },

  allowsSameOriginProbe(): boolean {
    return !isFollowerBoot();
  },

  sameOriginProbeOverride(readMarkerCookie: () => boolean): boolean | undefined {
    // Followers trust only CONNECT's page marker, never a dev-server or health probe.
    if (isFollowerBoot()) return readMarkerCookie();
    return undefined;
  },

  allowsDiagnosis(): boolean {
    // Even a failed /webviewer handshake must not start gateway REST in a follower.
    return !isFollowerBoot();
  },
};
