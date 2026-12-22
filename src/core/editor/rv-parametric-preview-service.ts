// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { ParametricEditStore } from './rv-parametric-edit-store';

/** A lease owns only its instance reference. The cache decides when to retire its asset. */
export interface ParametricPreviewLease {
  show(): void;
  release(): void;
}
export interface ParametricPreviewHost {
  valid(): boolean;
  calculate(values: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<ParametricPreviewLease>;
  close?(): void;
}

/** One throttle and one calculation per document/session/occurrence/component store.
 * Sample the newest pending draft as soon as the throttle and running job allow.
 * Cancellation invalidates a job, but never detaches from a shared computation:
 * await/release it before the next one. Raw pointer events cannot starve display. */
export class ParametricPreviewService {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private controller?: AbortController;
  private shown?: ParametricPreviewLease;
  private version = 0;
  private queued = false;
  private lastStart = -Infinity;
  private host?: ParametricPreviewHost;
  private before?: Readonly<Record<string, unknown>>;
  private closing: ParametricPreviewHost[] = [];

  constructor(private readonly store: ParametricEditStore, private readonly throttleMs = 250) {}

  draft(patch: Readonly<Record<string, unknown>>, makeHost: () => ParametricPreviewHost): void {
    if (!this.host) {
      this.host = makeHost();
      this.before = this.store.getSnapshot().draft;
      this.lastStart = -Infinity;
    }
    this.queued = true;
    this.store.update({ previewing: true, previewBusy: true, draft: { ...this.store.getSnapshot().draft, ...patch }, error: null });
    this.schedule();
  }

  /** Called before dispatching the existing commit command, or on Escape/target teardown. */
  cancel(): void {
    this.version++;
    this.controller?.abort();
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.queued = false;
    this.shown?.release();
    this.shown = undefined;
    if (this.host) this.closing.push(this.host);
    this.host = undefined;
    if (this.before) this.store.update({ previewing: false, previewBusy: false, draft: this.before });
    this.before = undefined;
    this.closeIdleHosts();
  }

  private closeIdleHosts(): void {
    if (!this.running) for (const host of this.closing.splice(0)) host.close?.();
  }

  private schedule(): void {
    if (!this.queued || this.running || this.timer !== undefined) return;
    const wait = Math.max(0, this.lastStart + this.throttleMs - Date.now());
    // Further drafts never reset this deadline (continuous dragging has a maximum wait).
    this.timer = setTimeout(() => { this.timer = undefined; void this.run(); }, wait);
  }

  private async run(): Promise<void> {
    const host = this.host;
    if (!host || !this.queued) return;
    if (!host.valid()) { this.cancel(); return; }
    // Incoming pointer values belong to the next sample. Accepting them only
    // when the worker is free keeps long calculations live during continuous
    // dragging, with at most one queued (always newest) draft.
    this.queued = false;
    this.running = true;
    this.lastStart = Date.now();
    const version = ++this.version;
    const controller = this.controller = new AbortController();
    const values = { ...this.store.getSnapshot().draft };
    let result: ParametricPreviewLease | undefined;
    try {
      result = await host.calculate(values, controller.signal);
      if (version !== this.version || controller.signal.aborted || !host.valid()) {
        result.release(); result = undefined;
        if (this.host === host && !host.valid()) this.cancel();
        return;
      }
      this.shown?.release();
      this.shown = result;
      result.show();
      result = undefined;
    } catch (e) {
      if (this.shown === result) this.shown = undefined;
      result?.release();
      if (version === this.version && host.valid()) {
        this.store.update({ error: e instanceof Error ? e.message : String(e) });
      }
    } finally {
      this.running = false;
      if (this.controller === controller) this.controller = undefined;
      if (this.host === host && version === this.version) this.store.update({ previewBusy: this.queued });
      this.closeIdleHosts();
      // Once the throttle has elapsed, hand off directly: another zero-delay
      // timer adds a turn (and 1 ms under fake timers) after every slow job.
      if (this.queued && Date.now() >= this.lastStart + this.throttleMs) void this.run();
      else this.schedule();
    }
  }
}

const services = new WeakMap<ParametricEditStore, ParametricPreviewService>();
export function parametricPreviewFor(store: ParametricEditStore): ParametricPreviewService {
  let service = services.get(store);
  if (!service) { service = new ParametricPreviewService(store); services.set(store, service); }
  return service;
}
