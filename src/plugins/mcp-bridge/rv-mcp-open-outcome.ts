// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { owns, prepareOpen, runOpenOutcome, type OpenRequest } from '../../core/engine/rv-document-open';
import { sceneReadyFields } from './rv-mcp-scene-ready';

class OpenRefusedError extends Error {
  constructor(readonly response: Record<string, unknown>) { super(String(response.error)); }
}

/** Readiness belongs to the same intent as lookup and load, including empty and create/open. */
export async function mcpOpenOutcome(viewer: unknown, failure: { kind: 'document' | 'project'; name: string },
  work: (request: OpenRequest) => Promise<string>,
): Promise<string> {
  const contextRequest = prepareOpen(failure.kind === 'document' ? 'document' : 'project-switch', failure.name);
  const outcome = await runOpenOutcome(contextRequest.current, async () => {
    const response = JSON.parse(await work(contextRequest));
    contextRequest.check();
    if (response.opened === false && !response.error) response.error = 'The project could not be opened.';
    if (response.error) throw new OpenRefusedError(response);
    if (response.opened === true || response.ok === true) {
      Object.assign(response, await sceneReadyFields(viewer));
      contextRequest.check();
    }
    return JSON.stringify(response);
  });
  if (!contextRequest.current()) return JSON.stringify({ opened: false, superseded: true });
  if (outcome.status === 'opened') return outcome.value;
  if (outcome.status === 'failed') {
    if (outcome.error instanceof OpenRefusedError) return JSON.stringify(outcome.error.response);
    const context = contextRequest.context;
    if (!context) return JSON.stringify({ opened: false, error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error) });
    if (failure.kind === 'document') {
      const { failCurrentDocumentOpen } = await import('../../core/hmi/scene/scene-store-open-failure');
      await failCurrentDocumentOpen(context, failure.name, outcome.error);
    } else {
      const { reportOpenFailure } = await import('../../core/hmi/open-failure-report');
      reportOpenFailure(context, { ...failure, reason: outcome.error });
    }
    if (owns(context)) {
      const error = outcome.error;
      return JSON.stringify({ opened: false, error: error instanceof Error ? error.message : String(error),
        ...(error instanceof Error && 'code' in error ? { code: error.code } : {}) });
    }
  }
  return JSON.stringify({ opened: false, superseded: true });
}
