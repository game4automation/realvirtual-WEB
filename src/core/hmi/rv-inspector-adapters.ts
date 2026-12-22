// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

type Adapters = [typeof import('../engine/rv-ui-meta'), typeof import('./rv-field-groups')];
let pending: Promise<Adapters> | undefined;
/** Chunk failures must not poison the next section mount or commit attempt. */
export function loadRuleAdapters(importer: () => Promise<Adapters> = () =>
  Promise.all([import('../engine/rv-ui-meta'), import('./rv-field-groups')])): Promise<Adapters> {
  return pending ??= Promise.resolve().then(importer)
    .catch(error => { pending = undefined; throw error; });
}

/** Install only after the lazy boundary; keep retry and draft bookkeeping out of startup. */
export function watchSection(root: HTMLElement | null, rules: (module: Adapters[1]) => void,
  groups: (module: Adapters[1]) => void, loadGroups: () => Promise<Adapters[1]>, refresh: () => void,
  loadAdapters = loadRuleAdapters): () => void {
  let live = true, ready = false, loading = false;
  let unsubscribe: (() => void) | undefined;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const load = () => {
    if (ready || loading) return;
    loading = true;
    loadAdapters().then(([meta, module]) => {
      if (!live) return;
      ready = true;
      rules(module);
      unsubscribe = meta.subscribeUiMeta(() => {
        if (meta.uiMetaLoaded()) groups(module);
        refresh();
      });
      loadGroups().then(result => { if (live) groups(result); }).catch(() => undefined);
    }).catch(() => undefined).finally(() => { loading = false; });
  };
  const rowOf = (target: EventTarget | null) => target instanceof Element
    ? target.closest<HTMLElement>('[data-field]') : null;
  const release = (row: HTMLElement, discard: boolean) => {
    // React commits the editor's refusal state after the event. Inspect that state next task.
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!live || !root?.contains(row)) return;
      if (!discard && row.querySelector('[role="alert"], [aria-invalid="true"], [role="alertdialog"], [data-testid="variant-field-error"], [data-testid="variant-field-applying"]')) return;
      delete row.dataset.groupDraft;
      refresh();
    }, 0);
    timers.add(timer);
  };
  const key = (event: KeyboardEvent) => {
    const row = rowOf(event.target);
    if (!row) return;
    if (event.key === 'Escape') { event.preventDefault(); release(row, true); }
    if (event.key === 'Enter') { release(row, false); load(); }
  };
  const blur = (event: FocusEvent) => {
    const row = rowOf(event.target);
    if (!row || (event.relatedTarget instanceof Node && row.contains(event.relatedTarget))) return;
    release(row, false);
    load();
  };
  // Sections that render only the consumed rows have no container; they still need the loader.
  root?.addEventListener('keydown', key, true);
  root?.addEventListener('focusout', blur, true);
  load();
  return () => {
    live = false;
    unsubscribe?.();
    timers.forEach(clearTimeout);
    root?.removeEventListener('keydown', key, true);
    root?.removeEventListener('focusout', blur, true);
  };
}
