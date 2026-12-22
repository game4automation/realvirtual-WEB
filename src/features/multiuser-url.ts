// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { FeatureLoader } from '../core/rv-feature-loader';
import { FOLLOWER_ROLE_PARAM, isFollowerBoot } from '../core/engine/rv-follower-flag';
import { readSessionStorage } from '../core/rv-safe-storage';

export async function ensureMultiuserFromUrl(
  viewer: { features: Pick<FeatureLoader, 'ensure'> },
  search = typeof window === 'undefined' ? '' : window.location.search,
): Promise<void> {
  const params = new URLSearchParams(search);
  if (isFollowerBoot() || params.get(FOLLOWER_ROLE_PARAM) === 'follower'
    || ['server', 'relay', 'multiuserServer', 'joinCode', 'code'].some(key => params.has(key))
    || readSessionStorage('rv-mu-local-host') !== null) {
    await viewer.features.ensure('multiuser', 'command:multiuser.link');
  }
}
