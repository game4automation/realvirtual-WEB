// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { RvDocumentEntry } from '../../project/rv-project-types';
import { readDocumentRef, stripConnectConfigSuffix, stripKnowledgeFileSuffix } from '../../project/rv-project-refs';
import type { DetailField } from './ProjectsDetailPane';

/**
 * The CONNECT and Knowledge reference rows of one document — one fact, both routes.
 *
 * The detail pane reaches a document by ID (a tree row) or by PATH (a card), and
 * both branches used to write these two rows out by hand (plan-461 V13). A
 * reference whose file is not in the listing is marked "— missing": a dead
 * reference is exactly what these rows exist to surface.
 */
export function refFields(
  doc: RvDocumentEntry | null | undefined,
  connectConfigs: readonly string[],
  knowledgeFiles: readonly string[],
): DetailField[] {
  const rows: DetailField[] = [];
  const connectRef = readDocumentRef(doc, 'connectRef');
  if (connectRef) {
    const shown = stripConnectConfigSuffix(connectRef);
    rows.push({
      label: 'CONNECT',
      value: connectConfigs.includes(connectRef) ? shown : `${shown} — missing`,
    });
  }
  const knowledgeRef = readDocumentRef(doc, 'knowledgeRef');
  if (knowledgeRef) {
    const shown = stripKnowledgeFileSuffix(knowledgeRef);
    rows.push({
      label: 'Knowledge',
      value: knowledgeFiles.includes(knowledgeRef) ? shown : `${shown} — missing`,
    });
  }
  return rows;
}
