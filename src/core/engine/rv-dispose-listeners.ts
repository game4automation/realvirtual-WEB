// realvirtual.io (formerly game4automation) (R) a Framework for Automation Concept Design, Virtual Commissioning and 3D-HMI
// Copyright(c) 2019 realvirtual GmbH - Usage of this source code only allowed based on License conditions see https://realvirtual.io/unternehmen/lizenz

/**
 * Ordered one-shot dispose listeners behind `BakedAsset.addDisposeListener` (plan-2517).
 * Generic: knows nothing about its subscribers (contract plugins 4; bake-picking 11).
 * Kept out of rv-bake-pipeline.ts so that file stays inside its line ratchet.
 */
const listenersOf = new WeakMap<object, Set<() => void>>();

/** Registers fn on owner unless owner is already disposed; each call gets its own identity. Returns the unsubscribe. */
export function addDisposeListenerFor(owner: { readonly disposed: boolean }, fn: () => void): () => void {
  // Each registration has its own identity, including the same fn twice.
  const listener = (): void => { fn(); };
  if (owner.disposed) return () => {};
  let set = listenersOf.get(owner);
  if (!set) { set = new Set(); listenersOf.set(owner, set); }
  set.add(listener);
  return () => { set.delete(listener); };
}

/** Runs owner's listeners once in registration order; failures are logged, later ones still run. */
export function runDisposeListenersFor(owner: object): void {
  const set = listenersOf.get(owner);
  if (!set) return;
  listenersOf.delete(owner);
  // Set iteration preserves registration order and safely skips a listener
  // removed by an earlier callback. The owner's disposed flag prevents
  // reentrancy and new registrations.
  for (const listener of set) {
    set.delete(listener);
    try { listener(); }
    catch (error) { console.error('[rv-bake] dispose listener failed', error); }
  }
}
