// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { DocumentInfo } from '../../src/core/project/rv-document-info';

/** Synthetic reconstruction of plan-2551 §2: no real library bytes or authored library text. */
export const incidentSummary = 'Synthetic gantry fixture: '.padEnd(200, 'x') + ' and drive';
export const incidentRowInfo: DocumentInfo = {
  v: 1, summary: incidentSummary.slice(0, 209), description: 'Newer project text retained as a whole.',
  updatedAt: '2026-11-08T00:00:00.000Z',
};
export const incidentBlockInfo: DocumentInfo = {
  v: 1, summary: incidentRowInfo.summary!.slice(0, 200), description: 'Older file text.',
  updatedAt: '2026-11-03T00:00:00.000Z',
};
