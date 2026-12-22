// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * boot-document-outcome — what the boot put on screen, for the Projects
 * dashboard's startup gate (plan-2578 fix 10, Thomas 2026-12-01: "Projects must
 * NEVER pop up in front of a restored model").
 *
 * The gate (`projects-auto-open.ts`) used to decide from the URL and the
 * configured start documents alone. A reload of the bare `/` that restored the
 * last model from `rv-webviewer-last-model` (the legacy default-model boot keeps
 * the address bar as typed) carried none of those signals, so the dashboard
 * opened over the model the user had just come back to.
 *
 * The boot (`applyStartModel`) now says what happened, and the gate waits for
 * that answer instead of guessing:
 *
 *  - `unknown`  — no boot reported anything (tests, an entry that never runs
 *    `applyStartModel`): the gate keeps its URL/config verdict.
 *  - `pending`  — the start routing is still running, or a load it started
 *    has not settled yet (the Firebase demo download, the deferred CONNECT
 *    project restore): the gate waits. Every such load publishes its final
 *    outcome when it settles, on success and on failure alike, so `pending`
 *    never outlives the boot's own loads.
 *  - `restored` — a document or model the session asked for is on screen (a
 *    deep link, the remembered session, the active scene, the last model, a
 *    configured start document, the reopened CONNECT project's document):
 *    the dashboard never opens by itself.
 *  - `empty`    — nothing was restored (a first visit that only got the
 *    catalogue's first model, nothing at all, a load or restore that failed):
 *    the dashboard may open.
 *
 * It also remembers that the gate has taken its one verdict of this page
 * session ({@link markStartupProjectsDecided}): the dashboard host unmounts in
 * some modes and a remount must not decide again. The boot routing's own
 * automatic opens ({@link openProjectsWhenBootSettled}) take that same one
 * verdict, after every boot restore settled — never one of their own.
 *
 * A tiny leaf store on purpose: the boot imports it eagerly, the gate lives in
 * the lazy dashboard host.
 */

export type BootDocumentOutcome = 'unknown' | 'pending' | 'restored' | 'empty';

let outcome: BootDocumentOutcome = 'unknown';
let startupDecided = false;
let bootOpenRequested = false;
let failurePresented = false;
const listeners = new Set<() => void>();

export function getBootDocumentOutcome(): BootDocumentOutcome {
  return outcome;
}

export function setBootDocumentOutcome(next: BootDocumentOutcome): void {
  if (next === outcome) return;
  outcome = next;
  for (const fn of [...listeners]) fn();
}

export function subscribeBootDocumentOutcome(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/**
 * The startup gate has taken its verdict for this page session. Lives here, not
 * in the hook: the dashboard host unmounts (Viewer mode) and remounts, and the
 * verdict must be taken once per boot, not once per mount.
 */
export function isStartupProjectsDecided(): boolean {
  return startupDecided;
}

export function markStartupProjectsDecided(): void {
  startupDecided = true;
}

/**
 * The boot routing itself asked for the dashboard (a missing document, a refused
 * heavy deep link, a hosted project without a start document). The dashboard
 * host's gate then leaves the open/shut verdict to {@link openProjectsWhenBootSettled}
 * and only presents a boot-restore failure ({@link takeRestoreFailurePresentation}).
 */
export function hasBootProjectsOpenRequest(): boolean {
  return bootOpenRequested;
}

/**
 * The boot-restore failure is presented once per page session (Codex round 3,
 * finding 3): it is shown by the dashboard host's gate even when the boot
 * routing's waiter takes the open verdict, and a remount must not show it
 * again. True the first time only.
 */
export function takeRestoreFailurePresentation(): boolean {
  if (failurePresented) return false;
  failurePresented = true;
  return true;
}

/** Resolves with the outcome once the boot's restores settled (immediately when nothing is pending). */
export function whenBootDocumentOutcomeSettled(): Promise<Exclude<BootDocumentOutcome, 'pending'>> {
  const now = outcome;
  if (now !== 'pending') return Promise.resolve(now);
  return new Promise((resolve) => {
    const off = subscribeBootDocumentOutcome(() => {
      const next = outcome;
      if (next === 'pending') return;
      off();
      resolve(next);
    });
  });
}

export interface BootProjectsOpenDeps {
  /** Resolves once no usage gate blocks interaction. */
  whenReleased(): Promise<unknown>;
  /** Opens the dashboard. */
  open(): void;
}

/**
 * The boot routing's automatic open (plan-2578 fix 10, Thomas 2026-12-01),
 * through the same startup decision as the dashboard host's gate: it waits until
 * every boot restore settled (the deferred CONNECT restore included), takes the
 * once-per-session verdict, and opens only when nothing was restored. Resolves
 * true when it opened.
 */
export async function openProjectsWhenBootSettled(deps: BootProjectsOpenDeps): Promise<boolean> {
  bootOpenRequested = true;
  const settled = await whenBootDocumentOutcomeSettled();
  if (startupDecided) return false;
  startupDecided = true;
  if (settled === 'restored') return false;
  await deps.whenReleased();
  deps.open();
  return true;
}

/** Test seam: back to `unknown`, undecided, no request, no listeners. */
export function resetBootDocumentOutcomeForTests(): void {
  outcome = 'unknown';
  startupDecided = false;
  bootOpenRequested = false;
  failurePresented = false;
  listeners.clear();
}
