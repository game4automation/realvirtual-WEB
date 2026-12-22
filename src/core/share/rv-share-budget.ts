// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { isReleased } from '../rv-release-gate';
import { DEFAULT_SHARE_BYTE_BUDGET } from './rv-share-fetch';

export const LARGE_SHARE_BYTE_BUDGET = 700 * 1024 * 1024;

export function shareByteBudget(): number {
  return isReleased('share.largeEnvelope') ? LARGE_SHARE_BYTE_BUDGET : DEFAULT_SHARE_BYTE_BUDGET;
}
