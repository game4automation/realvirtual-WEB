// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { clearProblem, reportProblem } from '../hmi/problems-store';
import type { RvDocumentEntry } from './rv-project-types';
import { protectedSummaryLength } from './rv-document-info-kept';

/** Transient scan diagnostic, independent of the persisted history notices below. */
export function reportSummaryLengthProblems(projectId: string, sourceKey: string, documents: readonly RvDocumentEntry[], previous: Set<string>): Set<string> {
  const ids = new Set<string>();
  for (const doc of documents) {
    const length = protectedSummaryLength(doc);
    if (length === undefined) continue;
    const id = `document-summary-too-long:${JSON.stringify([sourceKey, projectId, doc.id])}`;
    ids.add(id);
    reportProblem({ id, code: 'document-summary-too-long', severity: 'info',
      title: 'Longer project summary preserved',
      detail: `${doc.name} (${doc.path}): the project summary has ${length} characters; the shorter file prefix did not replace it.`,
    });
  }
  for (const id of previous) if (!ids.has(id)) clearProblem(id);
  return ids;
}

/** Read-only projection of row-owned text; no manifest writes on open. */
export function reportKeptDocumentInfoProblems(projectId: string, sourceKey: string, documents: readonly RvDocumentEntry[], previous: Set<string>): Set<string> {
  const ids = new Set<string>();
  for (const doc of documents) {
    const kept = doc.documentInfoKept ?? [];
    const newest = kept[0];
    if (!newest) continue;
    const id = `document-description-kept:${JSON.stringify([sourceKey, projectId, doc.id])}`;
    ids.add(id);
    const beginning = [newest.summary, newest.description].filter(Boolean).join(' — ').slice(0, 160);
    reportProblem({
      id, code: 'document-description-kept', severity: 'info',
      title: 'Description kept only in the project',
      detail: `${doc.name} (${doc.path}): ${kept.length} kept text(s). Newest: ${beginning}`,
      action: {
        label: 'Write into file', commandId: 'document.infoSet',
        args: {
          document: doc.id, summary: newest.summary ?? '', description: newest.description ?? '',
          expect: { projectId, sourceKey, documentId: doc.id },
        },
      },
    });
  }
  for (const id of previous) if (!ids.has(id)) clearProblem(id);
  return ids;
}
