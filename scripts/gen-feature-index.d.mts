// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CoreEntry, ModelOptionEntry, PrivateEntry } from './lib/feature-index.mjs';

export interface FeatureIndexOutput { rel: string; root: string; text: string; label: string; entries: Array<CoreEntry | PrivateEntry | ModelOptionEntry>; exportName?: string }
export function readRegisterFiles(root?: string): Array<{ rel: string; text: string }>;
export function readModelOptionFiles(root?: string): Array<{ rel: string }>;
export function renderFeatureIndices(root?: string, privateRoot?: string | null): FeatureIndexOutput[];
export function staleReasons(root: string, out: FeatureIndexOutput): string[];
export function defaultPrivateRoot(root?: string): string | null;
