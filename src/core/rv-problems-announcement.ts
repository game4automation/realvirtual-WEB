// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Moved out of hmi/problems-store.ts unchanged (file-size ratchet); that module re-exports it.

// ─── Summary line (plan-778 §2.7) ───────────────────────────────────────
// One short line ("2 libraries unavailable — Show") for problems that are
// `quiet` on purpose: the panel must not pop open over a project that just
// opened, but the user should still learn, once, that something is missing.
// One announcement at a time; the panel renders it and "Show" opens the panel
// filtered to the announcement's `code`.

/** A one-line summary of quiet problems, with the code the panel filters to on "Show". */
export interface ProblemsAnnouncement {
  /** Identity — re-announcing the same key with the same text is a no-op. */
  key: string;
  message: string;
  /** The problem `code` "Show" filters the panel to. */
  code: string;
  /** Per announcement; dismissals key on it. */
  readonly seq?: number;
}

let _announcement: ProblemsAnnouncement | null = null;
let _announcementSeq = 0;
const _announcementListeners = new Set<() => void>();

function notifyAnnouncement(): void {
  for (const l of _announcementListeners) {
    try { l(); } catch { /* a subscriber must never break the reporter */ }
  }
}

/** Put up (or replace) the summary line. */
export function announceProblems(a: ProblemsAnnouncement): void {
  if (_announcement && _announcement.key === a.key && _announcement.message === a.message && _announcement.code === a.code) return;
  _announcement = { ...a, seq: ++_announcementSeq };
  notifyAnnouncement();
}

/** Take the summary line down — only when it is still the one with `key` (null = any). */
export function withdrawProblemsAnnouncement(key: string | null = null): void {
  if (!_announcement) return;
  if (key !== null && _announcement.key !== key) return;
  _announcement = null;
  notifyAnnouncement();
}

/** Stable snapshot for `useSyncExternalStore`. */
export function getProblemsAnnouncement(): ProblemsAnnouncement | null { return _announcement; }

export function subscribeProblemsAnnouncement(listener: () => void): () => void {
  _announcementListeners.add(listener);
  return () => { _announcementListeners.delete(listener); };
}

/** Test seam of `resetProblemsForTests`: drop the line without notifying. */
export function dropProblemsAnnouncementForTests(): void { _announcement = null; }
