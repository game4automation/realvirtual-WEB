// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ReactNode } from 'react';
import { formatSignalText } from './rv-value-resolver';

/** Loaded only for a visible text reading, shared by badges, lists and the inspector. */
export function SignalTextDisplay({ value, children }: {
  value: string;
  children: (preview: string) => ReactNode;
}) {
  return children(formatSignalText(value));
}
