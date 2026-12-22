// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Controller ownership and Problems publication, loaded only for a model with panels. */
import {
  RVWebOperatorPanel, WEB_OPERATOR_PANEL_TYPE, WEB_OPERATOR_PANEL_PROBLEM,
  parseDock, subscribeWebOperatorPanelChanges,
  type WebOperatorPanelDock, type WebOperatorPanelEntry, type WebOperatorPanelHostTarget,
} from './rv-web-operator-panel';
import { isMobileDevice } from '../../hooks/use-mobile-layout';
import { isReleased } from '../rv-release-gate';
import { OPERATOR_PANEL_CLOSE_REFUSAL, registerPanelOpener } from '../hmi/panel-registry';
import { parseWebOperatorPanelConfig } from './rv-extras-validator';
import { OperatorPanelController } from '../hmi/operator-devices/operator-panel-model';
import { resolveSignalAccessName } from './rv-signal-placement-scope';
import { clearProblem, clearProblemsOfCode, reportProblem } from '../hmi/problems-store';

interface Slot {
  component: RVWebOperatorPanel;
  signature: string;
  presentation: string;
  controller: OperatorPanelController;
  /** Unsubscribe from the controller's snapshot channel (plan-673). */
  off: () => void;
}

const signatureOf = (c: RVWebOperatorPanel): string => {
  const src = c.configSource;
  return typeof src === 'string' ? src : JSON.stringify(src) ?? '';
};

function presentationOf(c: RVWebOperatorPanel): string {
  const values: unknown[] = [c.Title, c.Dock, c.StartCollapsed];
  if (isReleased('hmi.gameView')) values.push(c.Placement, c.Area, c.ShowOn);
  return JSON.stringify(values);
}

function visible(c: RVWebOperatorPanel): boolean {
  if (!isReleased('hmi.gameView')) return true;
  if (c.ShowOn === 'Mobile') return isMobileDevice();
  if (c.ShowOn === 'Desktop') return !isMobileDevice();
  return true;
}

function floatingArea(c: RVWebOperatorPanel) {
  if (!isReleased('hmi.gameView') || c.Placement !== 'Floating') return undefined;
  return ['bottom-left', 'middle-left', 'middle-right'].includes(c.Area) ? c.Area : 'bottom-right';
}

const problemId = (nodePath: string): string => `${WEB_OPERATOR_PANEL_PROBLEM}:${nodePath}`;

/** The answer to `ui.panel.close` on an operator panel (W5/W11, Thomas 2026-12-01); defined with the panel registry. */
export { OPERATOR_PANEL_CLOSE_REFUSAL };

const sameErrors = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((s, i) => s === b[i]);

/**
 * Viewer-owned: one {@link OperatorPanelController} per `WebOperatorPanel` in
 * the loaded model. The viewer calls {@link reset} on model load, {@link rescan}
 * when placements come or go and {@link clear} on model clear; component
 * changes arrive through the change channel. No per-frame work.
 */
export class WebOperatorPanelHost {
  private readonly _open = new Map<RVWebOperatorPanel, boolean>();
  private _currentTarget?: string;
  private readonly _offOpener: () => void;
  private readonly _slots = new Map<string, Slot>();
  private _entries: readonly WebOperatorPanelEntry[] = [];
  private readonly _listeners = new Set<() => void>();
  private _scheduled = false;
  private readonly _offChannel: () => void;

  constructor(private readonly target: WebOperatorPanelHostTarget) {
    this._offOpener = registerPanelOpener('operator-panel', {
      title: 'Operator panel',
      // A ControlWindow per WebOperatorPanel (plan-2578 P4, W5, Thomas 2026-12-01):
      // part of the machine, it never closes — `ui.panel.close` is refused with
      // the reason, its toggle (the title-bar collapse button) collapses / expands.
      kind: 'context',
      collapseInsteadOfClose: true,
      closeRefusal: () => OPERATOR_PANEL_CLOSE_REFUSAL,
      isOpen: target => { const entry = this._entryFor(target); return !!entry && entry.open !== false; },
      subscribe: cb => this.subscribe(cb),
      instances: () => this._entries.map(e => ({
        target: this.target.registry?.getAddressForNode(e.component.node) ?? undefined,
        panelId: e.panelId, open: e.open,
      })),
      targetComponentType: 'realvirtual.WebOperatorPanel',
      currentPanelId: target => {
        const address = target ?? this._currentTarget;
        const resolved = address ? this.target.registry?.resolveRefInOccurrence('', { address }) : null;
        const entry = resolved?.status === 'resolved' ? this._entries.find(e => e.component.node === resolved.node) : this._entries[0];
        return entry?.panelId;
      },
      currentTarget: () => {
        if (this._currentTarget) return this._currentTarget;
        const node = this._entries[0]?.component.node;
        return node ? this.target.registry?.getAddressForNode(node) ?? undefined : undefined;
      },
      setOpen: (open, target) => {
        const reg = this.target.registry;
        const address = target ?? this._currentTarget;
        const result = address?.includes('#') ? reg?.resolveRefInOccurrence('', { address }) : null;
        const node = result?.status === 'resolved' ? result.node : address && !address.includes('#') ? reg?.getNode(address) : null;
        const entry = address ? this._entries.find(e => e.component.node === node) : this._entries[0];
        if (!entry) return 'Target was not found or does not contain a WebOperatorPanel';
        this._currentTarget = reg?.getAddressForNode(entry.component.node) ?? undefined;
        this._open.set(entry.component, open);
        this._publish();
      },
    });
    this._offChannel = subscribeWebOperatorPanelChanges(() => this.requestRescan());
  }

  /** The entry an opener call addresses: its target, else the current one, else the first. */
  private _entryFor(target: string | undefined): WebOperatorPanelEntry | undefined {
    const reg = this.target.registry;
    const address = target ?? this._currentTarget;
    if (!address) return this._entries[0];
    const result = address.includes('#') ? reg?.resolveRefInOccurrence('', { address }) : null;
    const node = result?.status === 'resolved' ? result.node : !address.includes('#') ? reg?.getNode(address) : null;
    return this._entries.find(e => e.component.node === node);
  }

  ready(): Promise<void> { return Promise.resolve(); }

  /** The windows to render, in dock order. A new array on every change. */
  get entries(): readonly WebOperatorPanelEntry[] { return this._entries; }

  subscribe = (cb: () => void): (() => void) => {
    this._listeners.add(cb);
    return () => { this._listeners.delete(cb); };
  };

  getEntries = (): readonly WebOperatorPanelEntry[] => this._entries;

  /** Model loaded: rebuild every controller against the new signals. */
  reset(): void {
    this._stopAll();
    this._open.clear();
    this._currentTarget = undefined;
    this.rescan();
  }

  /** Reconcile with the registry: start new panels, rebuild edited ones, drop removed ones. */
  rescan(): void {
    this._scheduled = false;
    const reg = this.target.registry;
    const found = reg ? reg.getAll<RVWebOperatorPanel>(WEB_OPERATOR_PANEL_TYPE) : [];
    let changed = false;
    const seen = new Set<string>();
    for (const { path, instance } of found) {
      if (!(instance instanceof RVWebOperatorPanel) || instance.disposed || !visible(instance)) continue;
      seen.add(path);
      const signature = signatureOf(instance);
      const prev = this._slots.get(path);
      if (prev && prev.component === instance && prev.signature === signature) {
        const presentation = presentationOf(instance);
        if (prev.presentation !== presentation) {
          prev.presentation = presentation;
          changed = true;
        }
        continue;
      }
      prev?.off();
      prev?.controller.stop();
      this._slots.set(path, this._createSlot(instance, signature, path));
      changed = true;
    }
    for (const [path, slot] of this._slots) {
      if (seen.has(path)) continue;
      slot.off();
      slot.controller.stop();
      this._slots.delete(path);
      this._open.delete(slot.component);
      clearProblem(problemId(path));
      changed = true;
    }
    if (changed || this._entries.length !== this._slots.size) this._publish();
  }

  /** Model cleared: every window goes. */
  clear(): void {
    this._scheduled = false;
    this._open.clear();
    this._currentTarget = undefined;
    this._stopAll();
    clearProblemsOfCode(WEB_OPERATOR_PANEL_PROBLEM);
    if (this._entries.length > 0) {
      this._entries = [];
      this._notify();
    }
  }

  dispose(): void {
    this.clear();
    this._offChannel();
    this._offOpener();
    this._listeners.clear();
  }

  private _createSlot(c: RVWebOperatorPanel, signature: string, path: string): Slot {
    const parsed = parseWebOperatorPanelConfig(c.configSource);
    const controller = new OperatorPanelController(parsed.raw, {
      errors: parsed.errors,
      id: `web-operator-panel:${path}`,
      resolveSignalName: name => resolveSignalAccessName(c.node, name),
    });
    // plan-673: a controller's verdict is no longer final at `start()`. It can
    // move pending → ready (the signals arrived) or pending → invalid (the
    // feature activations ended without them), and the ENTRY carries both
    // `errors` and `pending` — so the window and the Problems panel have to be
    // re-published when it does. Only a change of THAT pair re-publishes; the
    // per-value snapshots a running panel emits are ignored here.
    const off = controller.subscribe(() => this._onControllerChanged(path));
    controller.start(this.target);
    return { component: c, signature, presentation: presentationOf(c), controller, off };
  }

  /** Re-publish when a controller's (errors, pending) pair no longer matches its entry. */
  private _onControllerChanged(path: string): void {
    const slot = this._slots.get(path);
    if (!slot) return;
    const entry = this._entries.find((e) => e.nodePath === path);
    if (!entry) return;
    const snap = slot.controller.getSnapshot();
    if (snap.pending === entry.pending && sameErrors(snap.errors, entry.errors)) return;
    this._publish();
  }

  private _stopAll(): void {
    for (const slot of this._slots.values()) {
      slot.off();
      slot.controller.stop();
    }
    this._slots.clear();
  }

  /** {@link rescan} on the next microtask (coalesced) — after the caller's registry changes settled. */
  requestRescan(): void {
    if (this._scheduled) return;
    this._scheduled = true;
    queueMicrotask(() => { if (this._scheduled) this.rescan(); });
  }

  private _publish(): void {
    const used = new Set<string>();
    const perDock = new Map<WebOperatorPanelDock, number>();
    const entries: WebOperatorPanelEntry[] = [];
    const paths = [...this._slots.keys()].sort();
    for (const nodePath of paths) {
      const { component, controller } = this._slots.get(nodePath)!;
      const config = controller.config;
      let panelId = config?.id ?? `web-operator-panel:${nodePath}`;
      for (let n = 2; used.has(panelId); n++) panelId = `${config?.id ?? 'web-operator-panel'}#${n}`;
      used.add(panelId);
      const dock = parseDock(component.Dock);
      const dockIndex = perDock.get(dock) ?? 0;
      const area = floatingArea(component);
      if (!area) perDock.set(dock, dockIndex + 1);
      const snapshot = controller.getSnapshot();
      const errors = snapshot.errors;
      const pending = snapshot.pending;
      const title = component.Title || config?.title || 'Operator panel';
      entries.push({
        nodePath, panelId, title, dock, dockIndex, floatingArea: area,
        open: this._open.get(component) ?? true,
        startCollapsed: component.StartCollapsed === true,
        controller, component, errors, pending,
      });
      if (errors.length > 0) {
        // plan-673: a panel that is WAITING is not a panel that is wrong. It
        // gets an `info` row, so the Problems panel keeps its warning count
        // honest and nobody is sent looking for a defect that will clear
        // itself; a real one keeps the `warning` it always had.
        reportProblem({
          id: problemId(nodePath),
          severity: pending ? 'info' : 'warning',
          code: WEB_OPERATOR_PANEL_PROBLEM,
          title: pending
            ? `Operator panel "${title}" is starting up`
            : `Operator panel "${title}" cannot be used`,
          detail: `${nodePath}: ${errors.slice(0, 6).join('; ')}${errors.length > 6 ? ` … and ${errors.length - 6} more` : ''}`,
          nodePath,
        });
      } else {
        clearProblem(problemId(nodePath));
      }
    }
    this._entries = entries;
    this._notify();
  }

  private _notify(): void {
    for (const cb of this._listeners) cb();
  }
}
