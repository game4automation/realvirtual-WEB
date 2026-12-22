// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { needsTermsForAction, requireTermsForAction } from '../hmi/usage-gate';

/** Generate and download document/project data only after the explicit action is accepted. */
export async function downloadDataExport(
  generate: () => BlobPart | null | undefined | Promise<BlobPart | null | undefined>,
  fileName: string, mime = 'text/plain;charset=utf-8',
): Promise<boolean> {
  if (needsTermsForAction() && !await requireTermsForAction('Export project data')) return false;
  const data = await generate();
  if (data == null) return false;
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  try {
    const anchor = document.createElement('a');
    anchor.href = url; anchor.download = fileName; anchor.click();
  } finally { setTimeout(() => URL.revokeObjectURL(url), 10_000); }
  return true;
}
