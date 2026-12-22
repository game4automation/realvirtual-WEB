// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Pure URL half of the document address writer; preserves unrelated parameters. */
export function documentLink(base: string, documentId: string | null, projectId: string | null = null): string {
  const url = new URL(base);
  if (documentId === null) url.searchParams.delete('doc');
  else url.searchParams.set('doc', documentId);
  if (projectId) url.searchParams.set('project', projectId);
  url.searchParams.delete('scene');
  url.searchParams.delete('model');
  return url.toString();
}
