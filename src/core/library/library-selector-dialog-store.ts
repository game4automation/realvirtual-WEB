// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import { createStore } from '../hmi/create-store';
import { commandRegistry, type CommandOrigin, type ExecuteResult } from '../hmi/rv-command-registry';
import {
  LIBRARY_SELECTOR_PROVIDER, LIBRARY_SELECTOR_SOURCE_ID, type LibrarySelectorOptions, type PartOption,
} from './library-selector-source';

interface DialogState {
  open: boolean;
  /** Retained on Cancel or success so observers can distinguish a close from invalidation. */
  session: number | null;
  node: string | null;
  busy: boolean;
  refusal: string | null;
  options: LibrarySelectorOptions | null;
  lastSwap: { node: string; value: unknown } | null;
  /**
   * Who opened the dialog. A subscriber may only answer a person's opening ('ui') with a
   * stricter command (e.g. stopping a run): an agent's `edit`-class open must never cause a
   * `sim`-class effect (commands-mcp 7).
   */
  openedBy: CommandOrigin | null;
}

const initial: DialogState = { open: false, session: null, node: null, busy: false, refusal: null, options: null, lastSwap: null, openedBy: null };

function createDialog(viewer: RVViewer) {
  const { subscribe, getSnapshot, set } = createStore(initial);
  const dispatch = { viewer, origin: 'ui' as const };
  let generation = 0;
  let hosts = 0;
  let preparing = false;
  let preparation: Promise<ExecuteResult> | undefined;
  let optionsDocument: { load: number; openId: number } | undefined;

  function sameDocument() {
    return optionsDocument && optionsDocument.load === viewer.loadGeneration
      && optionsDocument.openId === viewer.documentOpenId;
  }

  function documentChanged() {
    generation++;
    optionsDocument = undefined;
    set({ session: null, node: null, options: null, busy: false, refusal: 'The document changed. Close the dialog and try again.' });
  }

  async function load(node: string, request: number) {
    // An opening subscriber may need to restore the editable document first.
    // Resolve the address in the restored scene only after that command settles.
    if (preparation) {
      const result = await preparation;
      if (request !== generation) return;
      preparation = undefined;
      preparing = false;
      set({ busy: false, refusal: result.ok ? null : result.reason });
      if (!result.ok || request !== generation) return;
    }
    optionsDocument = { load: viewer.loadGeneration, openId: viewer.documentOpenId };
    const result = await commandRegistry.execute<LibrarySelectorOptions>('librarySelector.options', { node }, dispatch);
    if (request !== generation) return;
    if (!sameDocument()) return documentChanged();
    set(result.ok ? { options: result.value } : { refusal: result.reason });
  }

  function finish(session: number | null, lastSwap: DialogState['lastSwap'] = null) {
    generation++;
    preparing = false;
    preparation = undefined;
    optionsDocument = undefined;
    set({ ...initial, session, lastSwap });
  }

  return {
    subscribe, getSnapshot,
    mountHost() {
      hosts++;
      return () => { hosts--; };
    },
    hasHost: () => hosts > 0,
    reset: () => finish(null),
    onModelCleared() {
      if (!preparing) finish(null);
    },
    open(node: string, openedBy: CommandOrigin = 'ui') {
      if (getSnapshot().open) return;
      const request = ++generation;
      set({ ...initial, session: request, node, open: true, openedBy });
      if (request === generation) void load(node, request);
    },
    prepare(operation: () => Promise<ExecuteResult>) {
      if (!getSnapshot().open || getSnapshot().busy || getSnapshot().options) return;
      // The operation may clear the model synchronously, before returning its promise.
      preparing = true;
      set({ busy: true });
      preparation = operation();
    },
    close() {
      const { open, busy, session } = getSnapshot();
      if (open && !busy) finish(optionsDocument && !sameDocument() ? null : session);
    },
    async choose(option: PartOption) {
      const { node, open, busy, options, session } = getSnapshot();
      if (!open || !node || busy || option.selected || !options?.options.includes(option)) return;
      if (!sameDocument()) return documentChanged();
      const request = ++generation;
      set({ busy: true, refusal: null });
      if (request !== generation) return;
      const result = await commandRegistry.execute('layout.socketReplace', {
        socketAddress: node, catalogId: option.id,
        providerId: LIBRARY_SELECTOR_PROVIDER, sourceId: LIBRARY_SELECTOR_SOURCE_ID,
      }, dispatch);
      if (request !== generation) return;
      if (!sameDocument()) return documentChanged();
      if (!result.ok) set({ busy: false, refusal: result.reason });
      else finish(session, { node, value: result.value });
    },
  };
}

const dialogs = new WeakMap<RVViewer, ReturnType<typeof createDialog>>();
export function librarySelectorDialogFor(viewer: RVViewer) {
  let dialog = dialogs.get(viewer);
  if (!dialog) { dialog = createDialog(viewer); dialogs.set(viewer, dialog); }
  return dialog;
}
