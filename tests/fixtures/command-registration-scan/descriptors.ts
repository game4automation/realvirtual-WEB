// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { implementation } from './implementation';

export type CommandDescriptor = { id: string; eagerImpl: typeof implementation };
export function movableDescriptors(): CommandDescriptor[] {
  return [{ id: 'movable.move', eagerImpl: implementation }];
}
