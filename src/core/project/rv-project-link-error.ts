// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * One way out of a link error (plan-2677 F5): a label and `?project=…[&doc=…]` with the manifest ids,
 * never a path. The error card keeps every other parameter of the page (`fresh`, `source`, …).
 */
export interface LinkChoice { label: string; href: string }

/** `?project=<id>` plus `&doc=<id>` when a document is named, both from the manifest. */
export function linkChoiceHref(projectId: string, documentId?: string): string {
  const params = new URLSearchParams({ project: projectId });
  if (documentId) params.set('doc', documentId);
  return `?${params}`;
}

/** URL input errors, shown by the boot error card; never persisted as references. */
export class ProjectLinkError extends Error {
  constructor(readonly reason: 'project-not-found' | 'project-ambiguous' | 'document-not-member'
    | 'document-ambiguous' | 'folder-permission' | 'connect-timeout', message: string,
    /** What the card offers instead (plan-2677 F5); empty when there is nothing to choose. */
    readonly choices: readonly LinkChoice[] = [],
    /** The line above the choices, e.g. "Documents in this project:". */
    readonly choicesTitle = '') {
    super(message);
    this.name = 'ProjectLinkError';
  }
}
