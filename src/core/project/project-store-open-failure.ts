// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { currentOpenIntent, assertOwns, type DocumentOpenContext } from '../engine/rv-document-open';
import { reportOpenFailure } from '../hmi/open-failure-report';

/** The one P3 failure seam: false remains a refusal; thrown failures retain their cause. */
export class ProjectOpenFailedError extends Error {
  constructor(readonly openContext: DocumentOpenContext, readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'ProjectOpenFailedError';
  }
}

export async function failProjectOpen(context: DocumentOpenContext, error: unknown, begun: boolean, fail: () => Promise<void>, projectName?: string): Promise<never> {
  assertOwns(context);
  const name = projectName ?? currentOpenIntent()?.label ?? 'project';
  if (begun) { await fail(); assertOwns(context); }
  reportOpenFailure(context, { kind: 'project', name, reason: error });
  assertOwns(context);
  if (!begun) throw error;
  throw new ProjectOpenFailedError(context, error);
}

export interface ProjectOpenRefusal { reason: string; problemOnly: boolean }

export async function refuseProjectOpen(context: DocumentOpenContext, begun: boolean, fail: () => Promise<void>, projectName?: string, refusal?: ProjectOpenRefusal): Promise<void> {
  assertOwns(context);
  // The named boot restore warning can be hidden, so a pre-close refusal still needs a Problem.
  if (begun) { await fail(); assertOwns(context); }
  reportOpenFailure(context, {
    kind: 'project', name: projectName ?? currentOpenIntent()?.label ?? 'project',
    reason: refusal?.reason || 'The project could not be opened.', problemOnly: !begun && refusal?.problemOnly === true,
  });
  assertOwns(context);
}
