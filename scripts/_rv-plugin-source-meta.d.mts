// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export interface PluginSourceMeta {
  declaredModels: string[];
  hasRegister: boolean;
  hasUnregister: boolean;
}
export function extractPluginSourceMeta(source: string, fileName?: string): PluginSourceMeta;
