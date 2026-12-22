// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { TierManifest } from '../_workspace-lib.mjs';

export const CORE_INDEX_FILE: string;
export const CORE_INDEX_EXPORT: string;
export const REGISTER_FILE: RegExp;
export const GENERATOR_COMMAND: string;
export class FeatureIndexError extends Error { problems: string[]; constructor(problems: string[]); }

export interface CoreMarker { order: number; origin: 'core' | null }
export interface CoreEntry extends CoreMarker { rel: string; module: string; binding: string }
export interface CoreIndexEntry { binding: string; module: string | null; origin: string | null }
export function parseCoreMarker(text: string, rel?: string): CoreMarker | null;
export function exportedDefineFunction(text: string, rel?: string): string;
export function collectCoreEntries(files: ReadonlyArray<{ rel: string; text: string }>): CoreEntry[];
export function renderCoreIndex(entries: readonly CoreEntry[]): string;
export function parseCoreIndex(text: string): CoreIndexEntry[];
export function parseHostSequence(text: string, fn?: string): Array<{ binding: string; origin: string | null }>;

export const PRIVATE_CUSTOMER_INDEX_FILE: string;
export const PRIVATE_INTERNAL_INDEX_FILE: string;
export const PRIVATE_CUSTOMER_EXPORT: string;
export const PRIVATE_INTERNAL_EXPORT: string;
export const INTERNAL_INDEX_TIERS: readonly string[];
export interface PrivateEntry { id: string; tier: string; adapter: string; internalBody: string | null; sync: boolean; after: string[] }
export function partitionPrivateEntries(manifest: TierManifest, tierOf: (manifest: TierManifest, id: string) => string): { customer: PrivateEntry[]; internal: PrivateEntry[] };
export function renderAdapterLoader(entry: { adapter: string; internalBody?: string | null }, options?: { internalBody?: boolean }): string;
export function renderPrivateCustomerIndex(entries: readonly PrivateEntry[]): string;
export function renderPrivateInternalIndex(entries: readonly PrivateEntry[]): string;
export function parsePrivateIndexIds(text: string, exportName: string): string[];
export const MODEL_OPTIONS_INDEX_FILE: string;
export const MODEL_OPTIONS_EXPORT: string;
export const MODEL_OPTIONS_FILE: RegExp;
export interface ModelOptionEntry { rel: string; folder: string; module: string; binding: string }
export function collectModelOptionEntries(files: ReadonlyArray<{ rel: string }>): ModelOptionEntry[];
export function renderModelOptionsIndex(entries: readonly ModelOptionEntry[]): string;
export function parseModelOptionsIndex(text: string): string[];
export function renderCustomerWorkspacePlugins(entries: ReadonlyArray<{ id: string; adapter: string }>): string;
