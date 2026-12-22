// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';

/**
 * Counts the deferred imports that are still loading under one `DeferredScope`. Lets a
 * consumer start a time window only once the bodies have actually rendered (plan-2320 2.5a)
 * without being held up by imports of unrelated parts of the UI.
 */
class DeferredScopeStore {
  private count = 0;
  private readonly listeners = new Set<() => void>();
  inc(): void { this.count++; this.emit(); }
  dec(): void { this.count--; this.emit(); }
  subscribe = (l: () => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  snapshot = () => this.count > 0;
  private emit(): void { for (const l of [...this.listeners]) l(); }
}
const ScopeContext = createContext<DeferredScopeStore | null>(null);

/** Provides a scope in which `useDeferredImportsPending` sees the imports of its descendants. */
export function DeferredScope({ children }: { children: ReactNode }) {
  const store = useRef<DeferredScopeStore | null>(null);
  store.current ??= new DeferredScopeStore();
  return <ScopeContext.Provider value={store.current}>{children}</ScopeContext.Provider>;
}

const NEVER = { subscribe: () => () => undefined, snapshot: () => false };
/** True while a `deferredComponent` under the nearest `DeferredScope` is still importing. */
export function useDeferredImportsPending(): boolean {
  const store = useContext(ScopeContext) ?? NEVER;
  return useSyncExternalStore(store.subscribe, store.snapshot, () => false);
}

/**
 * `React.lazy` without the suspension (plan-2320).
 *
 * A lazy element suspends and is retried on a time-sliced retry lane. The live viewer keeps
 * re-rendering at a higher priority (KPI tiles, signals), and on a slow frame the retry of a
 * heavy body is interrupted and restarted forever: the Settings panel reserved its width and
 * never committed, and a section body stayed an empty box. Here the chunk is fetched in an
 * effect and the component arrives through an ordinary state update, which renders on a
 * blocking lane and always commits. The chunk stays a dynamic `import()`, so the eager
 * budget is unchanged.
 *
 * Until the chunk is there the component renders nothing (the quiet fallback of
 * `LazyPanelBoundary`). A failed import is re-thrown during render, so an enclosing
 * `LazyPanelBoundary` shows its "could not be loaded" notice exactly as it does for `lazy`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function deferredComponent<C extends ComponentType<any>>(
  load: () => Promise<{ default: C }>,
): C {
  let loaded: C | null = null;
  let pending: Promise<void> | null = null;
  let failure: unknown = null;
  const start = (): Promise<void> => {
    pending ??= load().then(
      m => { loaded = m.default; },
      err => { failure = err ?? new Error('chunk load failed'); pending = null; },
    );
    return pending;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function Deferred(props: any) {
    const [, rerender] = useState(0);
    const scope = useContext(ScopeContext);
    const renderedState = loaded ? 1 : failure ? 2 : 0;
    useEffect(() => {
      // The import may have settled between this render and this effect: reconcile.
      if (loaded || failure) {
        if ((loaded ? 1 : 2) !== renderedState) rerender(n => n + 1);
        return;
      }
      let live = true;
      let counted = true;
      scope?.inc();
      const done = () => { if (counted) { counted = false; scope?.dec(); } };
      void start().then(() => { done(); if (live) rerender(n => n + 1); });
      return () => { live = false; done(); };
    }, []);
    if (failure) throw failure;
    const Loaded = loaded as ComponentType<any> | null; // eslint-disable-line @typescript-eslint/no-explicit-any
    return Loaded ? <Loaded {...props} /> : null;
  }
  return Deferred as unknown as C;
}
