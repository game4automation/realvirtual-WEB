// SPDX-License-Identifier: AGPL-3.0-only
// Planner entry link parser (plan-2321). Lazy: only loaded when entry=planner, so it stays out of the eager graph.
import { isPlannerEntry } from '../rv-entry-intent';

const LIBRARY_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
export interface PlannerEntryIntent {
  library?: string;
  part?: string;
  invalid: Array<'library' | 'part'>;
}
export function plannerEntryIntent(search?: string): PlannerEntryIntent | null {
  if (!isPlannerEntry(search)) return null;
  const params = new URLSearchParams(search ?? globalThis.location?.search ?? '');
  const intent: PlannerEntryIntent = { invalid: [] };
  const library = params.get('library');
  if (library !== null) {
    if (LIBRARY_SLUG_RE.test(library)) intent.library = library;
    else intent.invalid.push('library');
  }
  const part = params.get('part');
  if (part !== null) {
    if (intent.library && part.length <= 256 && !CONTROL_RE.test(part)) intent.part = part;
    else intent.invalid.push('part');
  }
  return intent;
}
