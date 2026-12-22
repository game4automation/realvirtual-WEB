// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { getPlcPersistence, type PlcCodePersistResult, type PlcControl, type PlcDiagnostic } from '../plc-control';

/** Deployment reporting and persistence load only after the deploy command is invoked. */
export async function finishPlcDeploy(plc: PlcControl, code: string, target: string | undefined, diagnostics: PlcDiagnostic[]) {
  const errorCount = diagnostics.filter(d => d.severity === 'error').length;
  const result = {
    state: plc.state,
    errorCount,
    warningCount: diagnostics.filter(d => d.severity === 'warning').length,
    diagnostics,
  };
  // A program that does not compile never replaces the saved one.
  if (errorCount > 0) return { ...result, persisted: false, persistSkipped: 'compile errors — the saved program is unchanged' };
  // Persist like the PLC editor does — without it the program is gone after save/reload.
  const persistence = getPlcPersistence();
  if (!persistence) return { ...result, persisted: false };
  let saved: PlcCodePersistResult;
  try {
    saved = await persistence.persistCode(code, target);
  } catch (e) {
    saved = { persisted: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (saved.transient) return { ...result, persisted: false, persistSkipped: 'Shared model: code stays in this session.' };
  if (!saved.persisted) {
    return {
      ...result, persisted: false,
      error: `PLC program deployed but NOT saved to the scene (${saved.error ?? 'unknown reason'}) — it is lost on reload.`,
    };
  }
  return {
    ...result, persisted: true, persistedTo: saved.nodePath,
    ...(saved.document ? { document: saved.document } : {}),
    ...(saved.created ? { created: true } : {}),
    ...(saved.warning ? { warning: saved.warning } : {}),
  };
}
