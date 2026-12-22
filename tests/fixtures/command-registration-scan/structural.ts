// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

type CommandDescriptor<T> = { id: T };

export function install(registry: { register<T>(desc: CommandDescriptor<T>): void }): void {
  registry.register<string>({ id: 'structural' });
}
