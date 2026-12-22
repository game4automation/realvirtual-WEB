// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { orderProjectRows } from '../project/project-row-order';
import type { RvProject } from '../project/rv-project-types';
import { documentsOf } from '../project/rv-project-documents';

export const DRAFTS_FOLDER = 'Drafts';
export function isDraftDocument(projectId: string, relPath: string): boolean {
  return projectId === 'workspace-default' && relPath.startsWith(`${DRAFTS_FOLDER}/`);
}
export function draftRowsOf(manifest: RvProject | null) {
  return documentsOf(manifest).filter(row => isDraftDocument(manifest!.id, row.path));
}
export function projectRowsWithBrowser<T extends { id: string; projectId?: string; canManage?: boolean; canUnlink?: boolean }>(rows: readonly T[], browserRow: T): T[] {
  return orderProjectRows<T>([...rows.filter(row => row.id !== browserRow.id && row.projectId !== browserRow.id),
    { ...browserRow, canManage: false, canUnlink: false }]);
}
