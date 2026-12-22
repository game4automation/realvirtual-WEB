// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useMemo, useSyncExternalStore } from 'react';
import { Share } from '@mui/icons-material';
import type { UISlotProps } from '../rv-ui-plugin';
import { useActiveContexts } from '../hmi/ui-context-store';
import { ActionGroupPill, ActionSegment } from '../hmi/action-group';
import type { CommandRef } from '../hmi/rv-command-view';
import { getSharedGlbSnapshot, isSharedModelExportLocked, subscribeSharedGlb } from './rv-share-store';
import { shareTierPolicy } from './rv-share-policy';
import { shareSettingState, subscribeShareSetting } from './rv-share-setting';
import { useMobileLayout } from '../../hooks/use-mobile-layout';

export function shareButtonVisible({ embed, receiver }: {
  privateBuild?: boolean; embed: boolean; receiver: boolean;
}): boolean {
  return !embed && !receiver;
}

/**
 * TopBar view of `share.open`. Built from the same parts as its neighbours
 * (`ActionGroupPill` + `ActionSegment`, the pattern of the sim controls), so it
 * has their height, no elevation and their hover; `active` gives it the accent
 * blue. No own sizing or shadow: the pill owns both.
 */
export function ShareButton({ viewer, embedBuild = __RV_EMBED__ }: UISlotProps & {
  /** Build inputs are injectable for the slot's rendering tests. */
  privateBuild?: boolean;
  embedBuild?: boolean;
}) {
  const isMobile = useMobileLayout();
  const contexts = useActiveContexts();
  const shared = useSyncExternalStore(subscribeSharedGlb, getSharedGlbSnapshot);
  // plan-2563 F11: a receiver of an export-locked model has nothing to share either.
  const exportLocked = useSyncExternalStore(subscribeSharedGlb, isSharedModelExportLocked, isSharedModelExportLocked);
  const { enabled } = useSyncExternalStore(subscribeShareSetting, shareSettingState, shareSettingState);
  // The command runs against the viewer this TopBar belongs to, like the sim controls.
  const shareOpen = useMemo<CommandRef>(() => ({ id: 'share.open', viewer }), [viewer]);
  if (isMobile || !enabled || !shareButtonVisible({
    embed: embedBuild || contexts.has('connect-embed'),
    receiver: (!!shared.info && shareTierPolicy(shared.info.tier).viewerLock) || exportLocked,
  })) return null;
  return (
    <ActionGroupPill data-testid="share-button-pill">
      <ActionSegment command={shareOpen} active icon={<Share />} label="Share this model" title="Share this model" />
    </ActionGroupPill>
  );
}
