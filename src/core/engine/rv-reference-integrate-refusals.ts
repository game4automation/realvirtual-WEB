// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Shared A2 reasons for the integration entry, future commands and their views. Lazy only. */
import { reportProblem } from '../hmi/problems-store';
import { INTEGRATION_READ_ONLY_REFUSAL } from './rv-reference-integrate-read-only';

export const INTEGRATION_REFUSALS = {
  'integration-transaction': 'Integrating a reference cannot be part of a transaction.',
  'integration-editor-open': 'The document is open in the editor. Close the editor first.',
  'integration-no-document': 'No document is open. Open a document of the current project first.',
  'integration-transient-document': 'A transient document cannot integrate references. Save it into the open project first.',
  'integration-foreign-document': 'A document of another project cannot integrate references. Save a copy into the open project first.',
  'integration-read-only-document': INTEGRATION_READ_ONLY_REFUSAL.reason,
  'integration-variant-active': 'A variant is active. Activate the base first.',
  'integration-reference-loading': 'The reference is still loading. Wait for loading to finish first.',
  'integration-reference-missing': 'The reference is missing. Restore its source and reload first.',
  'integration-disabled-reference': 'The placement is disabled. Enable it and reload first.',
  'integration-trust-unknown': 'The part trust cannot be determined safely. Release its logic first, then reload.',
  'integration-logic-gated': 'The part logic is gated. Release its logic first, then integrate again.',
  'integration-trust-lower': 'The part has lower trust than the document. Release its logic first and open it in a document with compatible trust.',
  'integration-script-overrides': 'Script overrides cannot be matched safely to their live permission. Open the part, release its logic first, and apply or remove those overrides before integrating.',
  'integration-disabled-trust-unknown': 'The disabled part trust cannot be determined. Remove the placement, or enable it and release its logic first.',
  'integration-empty-selection': 'Nothing to integrate. Select a connected reference first.',
  'integration-nothing-to-integrate': 'Nothing to integrate. The open document contains no connected placements.',
  'integration-address-unknown': 'The address does not resolve in the open document. Check the placement address before replaying this command.',
  'integration-source-changed': 'The library part changed since this model was loaded. Reload the model, then integrate again.',
  'integration-source-unverifiable': 'The library part could not be compared with the loaded model. Reload the model, then integrate again.',
  'integration-not-placement': 'The addressed node is not an owned connected placement. Select a placement in this document.',
  'integration-already-integrated': 'The addressed placement is already integrated. Select a connected placement.',
  'integration-invalid-args': 'Use address and optional boolean recursive for reference.integrate, or no arguments for document.integrateReferences. Version 1 never relaxes trust checks.',
  'integration-base-unavailable': 'The document bytes are unavailable. Reopen the document first.',
  'integration-document-changed': 'The document changed while preparing the integration. Retry with the current document.',
  'integration-not-accepted': 'The document did not accept the integration (it is loading or being replaced). Retry after loading finishes.',
} as const;

export type IntegrationRefusalCode = keyof typeof INTEGRATION_REFUSALS;

export class IntegrationRefusal extends Error {
  constructor(readonly code: IntegrationRefusalCode, part?: string) {
    super(`${part ? `Part "${part}": ` : ''}${INTEGRATION_REFUSALS[code]}`);
  }
}

const reportedRefusals = new WeakSet<Error>();
/** Publish once even when the same refusal crosses executor and entry catches. */
export function reportIntegrationRefusal(error: Error, subject: string, code: string): void {
  if (reportedRefusals.has(error)) return;
  reportedRefusals.add(error);
  reportProblem({ id: `integrate:${subject}:${code}`, severity: 'error', code,
    title: 'Reference integration refused', detail: error.message });
}
