// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Args } from './implementation';
import { type implementation } from './implementation';

interface CommandRegistry {
  register<T>(desc: { impl: () => Promise<{ implementation: typeof implementation }> }): void;
}

export function install(target: CommandRegistry): void {
  target.register<Args>({ impl: () => import('./implementation') });
}
