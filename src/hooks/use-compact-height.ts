// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useMediaQuery } from '@mui/material';
import { useSyncExternalStore } from 'react';
import { isRecordingHmiActive, subscribeRecordingHmi } from '../core/engine/rv-recording-hmi';

/** CONNECT panel height density; independent of the mobile width layout. */
export const COMPACT_HEIGHT_BREAKPOINT = 800;

export type CompactOverride = 'auto' | 'on' | 'off';
export function compactHeightEnabled(short: boolean, recording: boolean, override: CompactOverride): boolean {
  return override === 'on' || (override === 'auto' && short && !recording);
}
export function useCompactHeight(override: CompactOverride = 'auto'): boolean {
  const short = useMediaQuery(`(max-height:${COMPACT_HEIGHT_BREAKPOINT - 1}px)`);
  const recording = useSyncExternalStore(subscribeRecordingHmi, isRecordingHmiActive, isRecordingHmiActive);
  return compactHeightEnabled(short, recording, override);
}
