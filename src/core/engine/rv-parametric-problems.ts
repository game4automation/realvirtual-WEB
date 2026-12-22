// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Problems of parametric generation (plan-2362). Kept out of the eager problems store; loaded with the parametric path. */
import { clearProblem, clearProblemsWhere, reportProblem } from '../hmi/problems-store';
import type { ParametricPortFinding } from './rv-parametric-port-scale';

import { NATIVE_CONSENT_REQUIRED_MESSAGE, type NativeConsentRequest } from '../project/rv-native-grants';
import { NATIVE_LOAD_CONSENT_MESSAGE } from '../project/rv-native-consent-protocol';

/** Codes of parametric generation; their ids start with `parametric-generation:` / `parametric-material:`, which `clearModel` retires. */
export const PARAMETRIC_GENERATION_PROBLEM_CODES = { a: 'blueprint-invalid', b: 'blueprint-limit', c: 'blueprint-unavailable', d: 'blueprint-execution-failed', e: 'parametric-material-undeclared', f: 'parametric-generator-refused', g: 'parametric-generation-failed' } as const;
export const PARAMETRIC_SAVED_GEOMETRY_MESSAGE = 'The saved base geometry is shown.';
export const NATIVE_VIEWER_REGENERATE_MESSAGE = 'Open this model in the editor to regenerate its approved component code';

export function reportParametricGenerationProblem(target: string, error: unknown): void {
  const e = error as { code?: string; message?: string } | null;
  // Native consent already reported its single entry for this opening.
  if (e?.code === 'consent-required') return;
  const code = Object.values(PARAMETRIC_GENERATION_PROBLEM_CODES).find(c => c === e?.code)
    ?? (e?.code === 'parametric-deferred' ? 'parametric-generator-refused' : 'parametric-generation-failed');
  reportProblem({ id: `parametric-generation:${target}`, severity: 'warning', code,
    title: 'Parametric generation could not run', detail: `${(e?.message ?? String(error)).replace(/[.\s]+$/, '')}. ${PARAMETRIC_SAVED_GEOMETRY_MESSAGE}`, nodePath: target });
}
/** Unsupported runtimes are kept as file data and never executed. */
export function reportUnknownParametricRuntime(target: string, runtime: string): void {
  reportProblem({ id: `parametric-generation:unknown-runtime:${target}`, severity: 'warning',
    code: 'parametric-runtime-unknown', title: 'Unknown component runtime',
    detail: `Unknown runtime ${runtime} on "${target}": the rule code is not run and the saved geometry is kept.`, nodePath: target });
}
export function clearParametricGenerationProblem(target: string): void {
  clearProblem(`parametric-generation:${target}`);
  clearProblem(`parametric-generation:unknown-runtime:${target}`);
}

/** Replace the assembly findings of this family, like the material findings. */
export function publishParametricPortProblems(family: string, findings: readonly ParametricPortFinding[]): void {
  const prefix = `parametric-generation:ports:${family}:`;
  clearProblemsWhere(p => p.id.startsWith(prefix));
  for (const finding of findings) {
    const entry = { id: `${prefix}${finding.node}`, title: 'Parametric port frame', detail: finding.message, nodePath: family };
    if (finding.code === 'parametric-port-not-leaf') {
      reportProblem({ ...entry, code: 'parametric-port-not-leaf', severity: 'warning' });
    } else {
      reportProblem({ ...entry, code: 'parametric-port-frame-invalid', severity: 'error' });
    }
  }
}
export function reportParametricMaterialUndeclared(family: string, part: string, material: string, notFound = false): void {
  reportProblem({ id: `parametric-material:${family}:${part}`, severity: 'warning', code: 'parametric-material-undeclared',
    title: notFound ? 'Blueprint material was not found' : 'Blueprint material is undeclared',
    detail: `Part "${part}" uses "${material}", which is ${notFound ? 'absent from the document and material library' : 'absent from Materials'}. The default material is used.`, nodePath: family });
}

/** One entry per opening, including Don't run, headless and repeated attempts. */
export function reportNativeConsentRequired(request: NativeConsentRequest, source: 'load' | 'command' = 'command'): void {
  reportProblem({ id: `parametric-generation:consent-required:${request.openId ?? 'missing'}`, severity: 'warning',
    code: 'consent-required', title: 'Component code was not run',
    detail: source === 'load' ? NATIVE_LOAD_CONSENT_MESSAGE : NATIVE_CONSENT_REQUIRED_MESSAGE });
}

/** Replay finalisation must still cap history and notify after an intake failure. */
export function reportNativeByteReplayProblem(target: string, error: unknown): void {
  console.warn('[rv-document] component code intake after replay failed:', error);
  const request = error as NativeConsentRequest & { code?: string } | null;
  if (request?.code === 'consent-required') reportNativeConsentRequired(request, 'load');
  else reportParametricGenerationProblem(target, error);
}

/**
 * plan-2429 (Codex MEDIUM 7): the material problems of one `Three` run, on every
 * execution path. Replaces the family's previous entries; an empty list clears them.
 */
export function publishNativeMaterialProblems(family: string, problems: readonly { code: string; part: string; message: string }[]): void {
  const prefix = `parametric-material:native:${family}:`;
  clearProblemsWhere(e => e.id.startsWith(prefix));
  for (const p of problems) {
    reportProblem({ id: `${prefix}${p.part}:${p.code}`, severity: 'warning', code: 'parametric-material-native',
      title: `Component code material problem (${p.code})`, detail: p.message, nodePath: family });
  }
}
