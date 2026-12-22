// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { movableDescriptors as descriptors, type CommandDescriptor } from './descriptors';

declare const ctx: { commands: { register<T>(desc: T): void } };
for (const d of descriptors()) ctx.commands.register<CommandDescriptor>(d);
