// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';
import { getActiveEditTarget } from '../hmi/rv-edit-target';
import { identityIdOf } from '../engine/rv-decode-identity';
import { awaitParametricRequest } from '../engine/rv-parametric-request';
import { randomUuid } from '../engine/rv-random-uuid';

export interface ParametricEditState {
  draft: Readonly<Record<string, unknown>>;
  sceneValues: Readonly<Record<string, unknown>>;
  pending: boolean;
  busy: boolean;
  error: string | null;
  buildInfo?: string;
  previewing?: boolean;
  previewBusy?: boolean;
}
export class ParametricEditStore {
  private state: ParametricEditState;
  private listeners = new Set<() => void>();
  private version = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private requests = new Set<AbortController>();
  constructor(values: Record<string, unknown>) {
    this.state = { draft: { ...values }, sceneValues: { ...values }, pending: false, busy: false, error: null };
  }
  getSnapshot = (): ParametricEditState => this.state;
  subscribe = (fn: () => void): (() => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  update(patch: Partial<ParametricEditState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }
  cancel(): void {
    this.version++;
    for (const controller of this.requests) controller.abort(Object.assign(
      new Error('Parametric request aborted. Retry the command.'),
      { code: 'consent-required', kind: 'aborted', requestId: randomUuid(), keys: [], openId: null }));
    this.update({ busy: false, pending: false });
  }
  request<T>(patch: Readonly<Record<string, unknown>>, valid: () => boolean,
    run: (values: Readonly<Record<string, unknown>>, current: () => boolean, signal?: AbortSignal) => Promise<T>,
    stale: () => T, signal?: AbortSignal): Promise<T> {
    const version = ++this.version;
    const controller = signal ? new AbortController() : undefined;
    const abort = () => controller?.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    if (controller) this.requests.add(controller);
    this.update({ draft: { ...this.state.draft, ...patch }, busy: true, pending: false, error: null });
    const current = () => !controller?.signal.aborted && version === this.version && valid();
    const step = awaitParametricRequest(this.tail.then(async () => {
      controller?.signal.throwIfAborted();
      if (!current()) return stale();
      const values = { ...this.state.draft };
      try {
        const work = controller ? run(values, current, controller.signal) : run(values, current);
        const result = await awaitParametricRequest(work, controller?.signal);
        if (current()) this.settle(result, values);
        return result;
      } catch (e) {
        if (current()) this.update({ busy: false, pending: false, error: e instanceof Error ? e.message : String(e) });
        throw e;
      } finally {
        if (version === this.version && !valid()) {
          this.version++;
          this.update({ busy: false, pending: false });
        }
      }
    }), controller?.signal).finally(() => {
      if (controller) this.requests.delete(controller);
      signal?.removeEventListener('abort', abort);
      if (controller?.signal.aborted && version === this.version) this.update({ busy: false, pending: false });
    });
    this.tail = step.catch(() => {});
    return step;
  }
  settle(result: unknown, values: Readonly<Record<string, unknown>>): void {
    const r = result as { status: string; values?: Record<string, unknown>; error?: { message?: string } };
    const info = result as { cacheHit?: boolean; stats?: { instances: number; meshes: number; vertices: number; elapsedMs: number }; generatorRuns?: number; variantBakes?: number };
    const buildInfo = info.stats ? `${info.stats.instances} instances, ${info.stats.meshes} meshes, ${info.stats.vertices} vertices, ${info.stats.elapsedMs} ms`
      : info.generatorRuns !== undefined ? `${info.generatorRuns} generator runs, ${info.variantBakes ?? 0} variant bakes` : undefined;
    const failed = r.status === 'failed';
    const success = r.status === 'applied' || r.status === 'unchanged';
    this.update({ ...(buildInfo ? { buildInfo: `${info.cacheHit ? 'Cache hit. ' : ''}${buildInfo}` } : {}), busy: false, pending: r.status === 'deferred',
      error: failed ? r.error?.message ?? 'Parametric rebuild failed. The previous variant is kept.' : null,
      ...(success ? { sceneValues: { ...(r.values ?? values) }, draft: { ...(r.values ?? values) } } : {}) });
  }
}
const documents = new WeakMap<object, WeakMap<object, Map<string, ParametricEditStore>>>();
export function parametricStoreFor(viewer: RVViewer, node: Object3D, document?: object): ParametricEditStore {
  const owner = document ?? getActiveEditTarget().documentKey ?? viewer.currentModelRoot ?? viewer;
  // Asset-editor nodes may lack an address; scope their identity by document.
  const address = viewer.registry?.getAddressForNode(node);
  const identity = address ?? identityIdOf(node);
  if (!identity) throw new Error('The parametric family has no node identity');
  // The scene-store adapter can survive a document switch; isolate its loaded sessions too.
  const session = viewer.currentModelRoot ?? viewer;
  let sessions = documents.get(owner);
  if (!sessions) { sessions = new WeakMap(); documents.set(owner, sessions); }
  let stores = sessions.get(session);
  if (!stores) { stores = new Map(); sessions.set(session, stores); }
  const key = JSON.stringify([identity, 'ParametricComponent']);
  let store = stores.get(key);
  if (!store) {
    store = new ParametricEditStore(node.userData.realvirtual?.ParametricComponent?.Values ?? {});
    stores.set(key, store);
  }
  return store;
}
