// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export const ROOT: string;
export const FIXTURE_REL: string;
export const WRITE_HINT: string;
export const CONTRACT_TEST_GLOB: RegExp;
export const MULTIUSER_AUGMENTATION: string;
export const EXPAND_DEPTH: number;
export const PROFILE_FIELDS: readonly string[];

export interface SeamTarget { name: string; module: string; symbol: string; members?: string[] }
export const SEAM_TARGETS: readonly SeamTarget[];

export interface SeamSurface { members: Record<string, string[]>; types: Record<string, string[]> }
export interface GeneratedSeamSurface { surface: SeamSurface; anyEntries: string[]; typescript: string }

export interface SeamProfileRow {
  id: string; family: string; entry: string; latestRegistration: string; callPoints: string; order: string;
  orderRule?: string | null; lateRegistration: string; release: string; contractTest: string;
  hits?: string[]; anchors?: { file: string; symbol: string }[];
}
export interface SeamFixture {
  $note?: string[];
  typescript?: string;
  version: number;
  versions: { version: number; plan: string; reason: string; date: string; approvedBy: string; [k: string]: unknown }[];
  anyEntries?: string[];
  seams: SeamProfileRow[];
  knownGaps: { seam: string; case: string; today: string; closedBy: string }[];
  legacySeams: { id: string; entry: string; takenUpBy: string; hits?: string[]; anchors?: { file: string; symbol: string }[] }[];
  notSeams: { reason: string; hits: string[] }[];
  surface?: SeamSurface;
}
export interface ScanResult { hits: string[]; privateScanned: boolean; surfacesScanned: boolean }
export interface BaseResult { status: 'ok' | 'absent' | 'no-repo' | 'error' | 'git-unavailable'; ref?: string | null; json?: SeamFixture; error?: string }

export function readSeamSurface(root?: string, options?: { targets?: readonly SeamTarget[]; extraRoots?: string[]; tsRoot?: string }): GeneratedSeamSurface;
export function privateRoot(root?: string): string | null;
export function scanSource(text: string, rel: string): string[];
export function uiSurfaceTokens(contractText: string): string[];
export function scanRegistrationPoints(root?: string, options?: { privateDir?: string | null }): ScanResult;
export function classifiedHits(fixture: Partial<SeamFixture>): { hit: string; list: string; id: string }[];
export function checkCompleteness(fixture: Partial<SeamFixture>, scan: ScanResult, options?: { root?: string; privateDir?: string | null }): string[];
export function sameSurface(a: unknown, b: unknown): boolean;
export function uncoveredSeamHits(seams: SeamProfileRow[] | undefined, targets?: readonly SeamTarget[]): string[];
export function checkFixture(fixture: SeamFixture, options?: { root?: string; contractTests?: string[]; targets?: readonly SeamTarget[] }): string[];
export function compareWithBase(base: SeamFixture | null, cur: SeamFixture): string[];
export function writeRefusal(base: SeamFixture | null, onDisk: SeamFixture | null, generated: GeneratedSeamSurface): string | null;
export function surfaceDiff(a: SeamSurface | undefined, b: SeamSurface | undefined): string[];
export function fixtureAtMergeBase(root?: string, options?: { git?: string }): BaseResult;
export function fixtureText(prev: Partial<SeamFixture> | null, generated: GeneratedSeamSurface): string;
export function guard(options?: {
  root?: string; fixture?: SeamFixture; generated?: GeneratedSeamSurface; base?: BaseResult; scan?: ScanResult;
  git?: string; onNote?: (note: string) => void; privateDir?: string | null;
}): string[];
