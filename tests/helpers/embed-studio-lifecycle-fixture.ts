// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, onTestFailed, vi } from 'vitest';
import type { WebGLRenderer } from 'three';
import type { RVEmbedViewer } from '../../src/embed/rv-embed-viewer';
import type { RVEmbedElement } from '../../src/embed/rv-embed-element';
import type { RVEmbedEnvironment } from '../../src/embed/rv-embed-environment';
import type { RVEmbedContactShadow } from '../../src/embed/rv-embed-contact-shadow';
import { rvEmbedManager } from '../../src/embed/rv-embed-manager';
import { MockIntersectionObserver } from '../embed-test-kit';
import { deferred } from './embed-studio-fixture';

type Bake = typeof import('../../src/embed/rv-embed-contact-shadow')['bakeEmbedContactShadow'];
type GateOwner = RVEmbedViewer | RVEmbedElement | (() => RVEmbedElement | null);
interface CallOwner { test: string; viewer: number }
// Keep the originating test attached to a renderer even after its fixture closes.
const rendererOwners = new WeakMap<WebGLRenderer, CallOwner>();
const viewerOwners = new WeakMap<RVEmbedViewer, CallOwner>();
let sequence = 0;

/** Per-test gates use renderer ownership and URL, never a module mock's once queue. */
export function createStudioLifecycleFixture(
  loader: { load: ReturnType<typeof vi.fn> },
  baker: { bake: ReturnType<typeof vi.fn> },
  bake: Bake,
) {
  const test = `${++sequence}: ${expect.getState().currentTestName}`;
  const clock = performance.now.bind(performance);
  const origin = clock();
  const trace: Array<{ stage: string; ms: number }> = [];
  const calls: Array<{
    kind: string; call: number; caller: CallOwner | null; helper: string | null;
    helperTest: string | null; url?: string; aborted: boolean;
  }> = [];
  const viewers = new Set<RVEmbedViewer>();
  const elements = new WeakSet<RVEmbedElement>();
  const listeners: Array<() => void> = [];
  const waiting = new Set<string>();
  let closed = false;
  let helperId = 0;
  let captured: ReturnType<typeof snapshot> | undefined;
  const mark = (stage: string) => trace.push({ stage, ms: clock() - origin });
  const snapshot = () => ({
    test, trace: trace.slice(), lastStage: trace.at(-1)?.stage ?? null,
    waiting: [...waiting], calls: calls.slice(),
    loaderCalls: loader.load.mock.calls.length, bakerCalls: baker.bake.mock.calls.length,
    manager: rvEmbedManager.state,
    viewers: [...viewers].map(viewer => ({
      disposed: viewer.isDisposed, suspended: viewer.isContextSuspended,
      renderedFrames: viewer.renderedFrames, quality: viewer.quality,
    })),
  });
  // Assertion/rejection unwinds finally before onTestFailed; timeouts can invoke
  // the hook while an await is still pending. Preserve pre-finally state in both paths.
  onTestFailed(() => console.error('[embed-studio-lifecycle trace] ' + JSON.stringify(captured ?? snapshot())));
  const capture = () => { captured ??= snapshot(); };
  const listen = (target: EventTarget, event: string) => {
    const handler = () => mark(event);
    target.addEventListener(event, handler);
    listeners.push(() => target.removeEventListener(event, handler));
  };
  const watchAbort = (name: string, signal: AbortSignal) => {
    if (signal.aborted) mark(`${name}:already-aborted`);
    // Use signal-specific stage names so overlapping generations remain identifiable.
    const handler = () => mark(`${name}:abort`);
    signal.addEventListener('abort', handler, { once: true });
    listeners.push(() => signal.removeEventListener('abort', handler));
  };
  const watchViewer = (viewer: RVEmbedViewer) => {
    if (viewers.has(viewer)) return;
    const previous = viewerOwners.get(viewer);
    if (previous && previous.test !== test) {
      mark(`loadModel:foreign:${previous.test}`);
      return;
    }
    viewers.add(viewer);
    const owner = { test, viewer: viewers.size };
    viewerOwners.set(viewer, owner);
    rendererOwners.set(viewer.renderer, owner);
    for (const event of ['webglcontextlost', 'webglcontextrestored']) listen(viewer.renderer.domElement, event);
    mark(`loadModel:viewer:${viewers.size}`);
  };
  const callerOf = (renderer: WebGLRenderer) => {
    // A synthetic restore replaces the renderer on an already registered viewer.
    if (!rendererOwners.has(renderer)) {
      const index = [...viewers].findIndex(viewer => viewer.renderer === renderer);
      if (index !== -1) rendererOwners.set(renderer, { test, viewer: index + 1 });
    }
    return rendererOwners.get(renderer) ?? null;
  };
  const matches = (owner: GateOwner, renderer: WebGLRenderer) => {
    const target = typeof owner === 'function' ? owner() : owner;
    if (!target) return false;
    return 'renderer' in target ? target.renderer === renderer
      : target.shadowRoot?.querySelector('canvas') === renderer.domElement;
  };
  function gate<T>(kind: string, owner: GateOwner, url?: string) {
    const started = deferred<AbortSignal>();
    const result = deferred<T>();
    const id = `${kind}:${++helperId}`;
    let consumed = false;
    const entry = {
      id, url, result: result.promise,
      matches: (renderer: WebGLRenderer, requestedUrl?: string) => !consumed
        && matches(owner, renderer) && url === requestedUrl,
      consume: (signal: AbortSignal) => {
        consumed = true;
        mark(`${id}:started`);
        watchAbort(id, signal);
        started.resolve(signal);
        return result.promise;
      },
      cancel: () => { if (consumed) result.reject(new DOMException('Test cleanup', 'AbortError')); },
      get consumed() { return consumed; },
    };
    mark(`${id}:registered${url ? `:${url}` : ''}`);
    return {
      entry, started: started.promise,
      resolve: (value: T) => { mark(`${id}:resolve`); result.resolve(value); },
      reject: (error: unknown) => { mark(`${id}:reject`); result.reject(error); },
    };
  }
  const environments: ReturnType<typeof gate<RVEmbedEnvironment>>['entry'][] = [];
  const shadows: ReturnType<typeof gate<RVEmbedContactShadow>>['entry'][] = [];
  const recordCall = (kind: string, renderer: WebGLRenderer, signal: AbortSignal, helper: string | null, url?: string) => {
    const call = kind === 'environment' ? loader.load.mock.calls.length : baker.bake.mock.calls.length;
    const caller = callerOf(renderer);
    calls.push({ kind, call, caller, helper, helperTest: helper ? test : null, url, aborted: signal.aborted });
    mark(`${kind}:call:${call}:${helper ?? 'default'}:${caller?.test ?? 'unknown'}`);
  };
  loader.load.mockReset().mockImplementation((renderer: WebGLRenderer, url: string, signal: AbortSignal) => {
    const owned = !closed && callerOf(renderer)?.test === test && !signal.aborted;
    const pending = owned ? environments.find(entry => entry.matches(renderer, url)) : undefined;
    recordCall('environment', renderer, signal, pending?.id ?? null, url);
    if (pending) {
      // Deliberately ignore abort: the consumer must dispose even late PMREM results.
      return pending.consume(signal);
    }
    if (!owned) throw new DOMException('Foreign or closed studio fixture', 'AbortError');
    throw new Error(`No environment gate for ${url} in ${test}`);
  });
  baker.bake.mockReset().mockImplementation((...args: Parameters<Bake>) => {
    const [renderer, , , , , , signal] = args;
    const owned = !closed && callerOf(renderer)?.test === test && !signal.aborted;
    const pending = owned ? shadows.find(entry => entry.matches(renderer)) : undefined;
    recordCall('shadow', renderer, signal, pending?.id ?? null);
    if (!owned) throw new DOMException('Foreign or closed studio fixture', 'AbortError');
    // Deliberately ignore abort, exercising the shared generation/adoption gate.
    return pending ? pending.consume(signal) : bake(...args);
  });
  return {
    mark, capture, watchViewer,
    async wait<T>(stage: string, work: () => T | PromiseLike<T>): Promise<T> {
      mark(`${stage}:before`);
      waiting.add(stage);
      try {
        const result = await work();
        mark(`${stage}:after`);
        return result;
      } catch (error) { capture(); throw error; }
      finally { waiting.delete(stage); }
    },
    append(element: RVEmbedElement) {
      if (!elements.has(element)) {
        elements.add(element);
        for (const event of ['rv-ready', 'rv-error', 'rv-look-ready', 'rv-quality-change']) listen(element, event);
        const suspend = element.suspendManagedContext;
        vi.spyOn(element, 'suspendManagedContext').mockImplementation(() => {
          mark('suspendManagedContext:before');
          const result = suspend.call(element);
          mark(`suspendManagedContext:after:${result}`);
          return result;
        });
      }
      mark('append:before');
      document.body.append(element);
      // These are lighting tests, not offscreen recycling tests. The mock observer
      // must deliver visibility: otherwise the real 10 s manager timer can cancel
      // a lazy look import on a busy GPU worker before its started gate resolves.
      MockIntersectionObserver.latest().emit(element, 1);
      mark('append:visible');
    },
    delayEnvironment(url: string, owner: GateOwner) {
      const pending = gate<RVEmbedEnvironment>('environment', owner, url);
      environments.push(pending.entry);
      return pending;
    },
    delayShadow(owner: GateOwner) {
      const pending = gate<RVEmbedContactShadow>('shadow', owner);
      shadows.push(pending.entry);
      return pending;
    },
    async close() {
      closed = true;
      const gates = [...environments, ...shadows];
      for (const pending of gates) pending.cancel();
      await Promise.allSettled(gates.filter(pending => pending.consumed).map(pending => pending.result));
      for (const remove of listeners) remove();
    },
  };
}
