// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { movableDescriptors, type CommandDescriptor } from './descriptors';

interface Target {
  register: (desc: CommandDescriptor) => void;
}

export function install(target: Target): void {
  movableDescriptors().forEach(desc => target.register(desc));
}
