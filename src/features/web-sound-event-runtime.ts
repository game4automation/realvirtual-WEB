// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import { getSharedAudioContext } from '../core/rv-audio-context';
import type { RVSoundEngine } from '../core/audio/rv-audio-engine';
import { getRegisteredWebSoundEvents, subscribeWebSoundEventHub, type RVWebSoundEvent } from '../core/engine/rv-web-sound-event';
import { wireBoolSignal } from '../core/engine/rv-signal-wiring';
import { isSignalSourceSynchronized } from '../core/engine/rv-signal-sync';
import type { SignalApplyContext } from '../core/engine/rv-signal-reapply-registry';
import { getDriveSpeedOverride } from '../core/engine/rv-speed-override';
import { getSoundSettings, soundSettingsStore } from '../core/hmi/sound-settings-store';

interface EventBinding { dispose(): void; reset(): void }
export type WebSoundEventWiring = (component: RVWebSoundEvent, viewer: RVViewer, play: () => void) => EventBinding;
export interface WebSoundEventRuntime {
  readonly events: readonly RVWebSoundEvent[];
  sync(): void;
  syncEngine(): void;
  gesture(event: Event): false | ((running: boolean) => void);
  endGesture(running: boolean): void;
  clear(): void;
  dispose(): void;
}
export type WebSoundEventRuntimeFactory = (
  viewer: RVViewer, engine: () => RVSoundEngine | null, changed: () => void,
) => WebSoundEventRuntime;

/** Only levels reaching the store can produce edges; transports may coalesce pulses. */
export const wireWebSoundEvent: WebSoundEventWiring = (component, viewer, play) => {
  const store = component.signalStore;
  const address = component.signalAddress;
  let baseline = false;
  let binding = true;
  let lastShot = -Infinity;
  const reset = (): void => {
    baseline = component.signalValue;
    lastShot = -Infinity;
  };
  if (!store || !component.active) return { dispose() {}, reset };
  const name = address ? store.exactNameForPath(address)! : null;
  const apply = (value: boolean, context?: SignalApplyContext): void => {
    const previous = baseline;
    baseline = value;
    const source = name ? viewer.signalBindingManager?.getConnectSourceForTarget(name) ?? name : null;
    if (binding || context?.replay || previous === value
      || (source && !isSignalSourceSynchronized(store, source)) || viewer.isSimulationPaused || !(getDriveSpeedOverride() > 0)) return;
    if (component.edge !== 'Both' && (component.edge === 'Rising' ? !value : value)) return;
    const now = viewer.simTime;
    if (now < lastShot) lastShot = -Infinity;
    if (now - lastShot + 1e-9 < component.minInterval) return;
    lastShot = now;
    play();
  };
  reset();
  const dispose = address
    ? wireBoolSignal(store, address, apply, undefined, viewer.signalReapply).unsubscribe
    : component.subscribeDirectSignal(apply);
  binding = false;
  return { dispose, reset };
};

/** Per-viewer collection and subscriptions stay behind the component feature. */
export const createWebSoundEventRuntime: WebSoundEventRuntimeFactory = (viewer, engine, changed) => {
  let events: RVWebSoundEvent[] = [];
  const bindings = new Map<RVWebSoundEvent, EventBinding>();
  let bulk = false;
  // The first held contact owns the activation. Additional fingers can unlock
  // audio without replacing that contact or its start pulse.
  const contacts = new Set<number>();
  let pending: { pointer?: number; released?: number; edges: Set<RVWebSoundEvent>; attempts: number } | undefined;
  let waiting = false;
  const cancel = () => { pending = undefined; contacts.clear(); };
  const play = (event: RVWebSoundEvent): void => {
    if (pending) {
      // A refused release keeps its edges for touchend, but collects no later pulses.
      if (pending.released !== undefined && !pending.attempts && !contacts.size) return;
      // Latest eligible edge per source, in last-edge order.
      pending.edges.delete(event);
      pending.edges.add(event);
      return;
    }
    if (waiting || getSharedAudioContext()?.state !== 'running') return;
    const audio = engine();
    audio?.setSimulationState(getDriveSpeedOverride(), viewer.isSimulationPaused);
    audio?.playEventShot(event, event.node, event.sound, event.volume, event.render);
  };
  const syncEngine = (): void => { engine()?.setEventSources(events.map(e => ({ owner: e, node: e.node, clip: e.sound === 'Custom' ? e.Clip : undefined }))); };
  const syncBindings = (): void => {
    if (!getSoundSettings().enabled) {
      cancel();
      for (const binding of bindings.values()) binding.dispose();
      bindings.clear();
      return;
    }
    for (const event of events) {
      // An unresolved slot is not a binding. A later restore/rebind must be
      // able to wire it instead of finding a cached no-op subscription.
      if (bindings.has(event) || !event.active) continue;
      bindings.set(event, wireWebSoundEvent(event, viewer, () => play(event)));
    }
  };
  const sync = (edited?: RVWebSoundEvent): void => {
    if (bulk) return;
    // Delete parks live instances in the editor trash. Registry membership,
    // rather than visibility or scene ancestry, determines participation.
    // During init the load's registry is already valid; viewer.registry is
    // adopted later. The component's own registry follows trash undo/redo too.
    events = [...getRegisteredWebSoundEvents()].filter(e => e.scene === viewer.scene && e.isRegistered);
    for (const [event, binding] of bindings) {
      if (event !== edited && events.includes(event)) continue;
      pending?.edges.delete(event);
      binding.dispose();
      bindings.delete(event);
    }
    syncEngine();
    syncBindings();
    changed();
  };
  const off = [
    subscribeWebSoundEventHub(sync),
    soundSettingsStore.subscribe(syncBindings),
    viewer.on('editor-structure-changed', () => { sync(); }),
    viewer.on('layout-content-added', () => { sync(); }),
    viewer.on('simulation-reset', () => { cancel(); for (const binding of bindings.values()) binding.reset(); }),
  ];
  const clear = (): void => {
    cancel();
    bulk = true;
    try {
      // Include parked editor instances, which are absent from the active list.
      for (const event of [...getRegisteredWebSoundEvents()]) {
        if (event.scene === viewer.scene) event.dispose();
      }
    } finally { bulk = false; }
    sync();
  };
  return {
    get events() { return events; }, sync, syncEngine, clear,
    endGesture(running) {
      // A successful resume unlocks the shared context, even when it was
      // requested by an earlier contact. Drain the current sequence once.
      const edges = pending?.edges;
      cancel();
      waiting = false;
      if (running && edges && getSoundSettings().enabled) {
        for (const source of edges) play(source);
      }
    },
    gesture(event) {
      const pointer = event as PointerEvent;
      waiting = true;
      switch (event.type) {
        case 'pointercancel':
          contacts.delete(pointer.pointerId);
          if (pending && pointer.pointerId === pending.released) pending.released = undefined;
          if (pointer.pointerId === pending?.pointer) cancel();
          return false;
        case 'touchcancel':
          if ((event as TouchEvent).touches?.length) return false;
          cancel();
          return false;
        case 'blur':
          cancel();
          return false;
        case 'pointerdown':
          if (!contacts.size) pending = { pointer: pointer.pointerId, edges: new Set(), attempts: 0 };
          else if (pending) pending.released = undefined;
          contacts.add(pointer.pointerId);
          if (pointer.pointerType === 'touch') return false;
          break;
        case 'keydown':
          if (pending?.released !== undefined && !contacts.size && !pending.attempts) cancel();
          pending ??= { edges: new Set(), attempts: 0 };
          break;
        case 'pointerup':
          if (!contacts.delete(pointer.pointerId) || pointer.pointerType !== 'touch') return false;
          // WebKit may only accept this contact's touchend, even after pointerup has settled.
          if (pending) pending.released = pointer.pointerId;
          break;
        case 'touchend': {
          const retry = pending?.released !== undefined;
          const held = (event as TouchEvent).touches?.length;
          if (!retry && (!contacts.size || held)) return false;
          if (!held) contacts.clear();
          if (pending) pending.released = undefined;
          if (retry && getSharedAudioContext()?.state === 'running') return false;
          break;
        }
      }
      const sequence = pending;
      if (!sequence) return false;
      sequence.attempts++;
      return running => {
        // Another release may have started a second resume before this one settled.
        sequence.attempts--;
        if (!running && sequence === pending && !sequence.attempts && sequence.released === undefined) cancel();
      };
    },
    dispose() {
      cancel();
      for (const unsubscribe of off) unsubscribe();
      for (const binding of bindings.values()) binding.dispose();
      bindings.clear();
      events = [];
      syncEngine();
    },
  };
};
