// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { hasSignalCommentAddress, signalCommentPrefix } from './rv-signal-comment-prefix.mjs';
export { signalCommentPrefix };

export function signalCommentRefusal(value: unknown, previous?: unknown): string | undefined {
  if (value == null || value === previous) return;
  if (typeof value !== 'string') return 'Comment must be a string';
  if (hasSignalCommentAddress(value)) return 'Enter the controller address in CONNECT and keep only text in Comment.';
}
