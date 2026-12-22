// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export function install(registry: { register(desc: unknown): () => void }): void {
  registry.register({
    id: 'feature.retry', label: 'Retry', scope: 'none', argsSchema: {},
    impl: () => import('./implementation'),
  });
}
