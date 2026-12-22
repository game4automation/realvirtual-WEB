// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

//! Type declarations for _project-thumbnails.mjs; keep in sync with its runtime exports.

export interface ProjectThumbnailTarget {
  id: string;
  name: string;
  path: string;
  /** The row's `thumbnail` before the render, or null. */
  previous: string | null;
}

export function projectDocumentUrl(base: string, projectId: string, docId: string, projectUrl?: string): string;

export function selectThumbnailTargets(
  manifest: { documents?: unknown[] } | null | undefined,
  opts: { fileExists: (rel: string) => boolean; only?: string[] | null },
): { targets: ProjectThumbnailTarget[]; unknown: string[] };

export function projectThumbnailPointer(id: string, hash8: string, ext: 'webp' | 'png'): string;

export function withThumbnailPointers(text: string, pointers: Record<string, string>): string;

export function staleThumbnailSidecars(id: string, nextPointer: string, names: string[]): string[];
