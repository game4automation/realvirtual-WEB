// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// ─── The dirty question (the dashboard host asks it, a headless caller cannot) ──

type DirtyAsker = () => Promise<boolean>;
interface DirtyRegistration {
  ask: DirtyAsker;
  canAsk: () => boolean;
}
let dirtyAsker: DirtyRegistration | null = null;

/** The dashboard registers its unsaved-changes dialog; cleanup cancels its pending questions. */
export function registerOpenInEditorDirtyAsker(ask: DirtyAsker, canAsk: () => boolean): () => void {
  let active = true;
  const pending = new Set<() => void>();
  const registration: DirtyRegistration = {
    canAsk,
    ask: () => new Promise<boolean>((resolve, reject) => {
      if (!active) { resolve(false); return; }
      const finish = (answer: boolean) => { pending.delete(cancel); resolve(answer); };
      const cancel = () => finish(false);
      const fail = (error: unknown) => { pending.delete(cancel); reject(error); };
      pending.add(cancel);
      try { void ask().then(finish, fail); } catch (error) { fail(error); }
    }),
  };
  dirtyAsker = registration;
  return () => {
    active = false;
    for (const cancel of pending) cancel();
    if (dirtyAsker === registration) dirtyAsker = null;
  };
}

export function getOpenInEditorDirtyAsker(): DirtyRegistration | null {
  return dirtyAsker;
}
