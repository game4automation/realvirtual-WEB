// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

declare const importFormatRegistry: { register(name: string): void };
declare const exportProviderRegistry: typeof importFormatRegistry;
declare const inspector: typeof importFormatRegistry;
importFormatRegistry.register('input');
exportProviderRegistry.register('output');
inspector.register('field');
// commandRegistry.register({ id: 'comment' })
export function install(registry: { register(desc: unknown): void }): void {
  registry.register({ id: 'seam', label: 'ctx.commands.register()' });
}
