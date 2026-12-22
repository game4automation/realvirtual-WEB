// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * operator-panel-commands — `operatorPanel.press` (plan-2337): an agent works
 * a device of a `WebOperatorPanel` the way an operator does.
 *
 * The press runs through the panel's own controller — {@link
 * OperatorPanelController.holdInput} / `releaseInput` / `write`, the methods
 * the window's devices call — so a click and a command write through ONE
 * writer (`hmi:<panel>`, contract-signals 6) and a press is a model state the
 * window shows (contract-commands-mcp 1/2). It works whether or not the
 * window is mounted.
 *
 * Supported devices: momentary push buttons that write a signal, two-position
 * selector switches and emergency stops. An emergency stop latches: a press
 * without `position` (or `position: "pressed"`) pushes it in, `position:
 * "released"` releases it — testing the E-stop chain is part of virtual
 * commissioning (gate decision G1, revised 2026-11-13). Refused, each with
 * its reason:
 *  - a target signal that is not a PLC input, or that is forced
 *    (contract-signals 1 / 5) — nothing is written then.
 *
 * A button bound to a command (`command` in the panel JSON) runs that command
 * through the registry, exactly like the click on the panel: the command's own
 * rule, undo step and macro line apply, with the origin of the press. This is
 * the ONE recorded exception to contract-commands-mcp 7 (decision Thomas,
 * 2026-11-13): the bound command runs under the class of `operatorPanel.press`
 * (`edit`), like an operator's click. It is pinned by
 * `tests/operator-panel-press-contract-exception.node.test.ts` — do not copy
 * the pattern into another command.
 *
 * The press itself is a runtime command: no history step, never a macro line
 * (contract-commands-mcp 3 / 6). Release is guaranteed: after `holdMs`, on an error, on a model
 * change and on a simulation reset.
 */

import type { RVViewer } from '../../rv-viewer';
import {
  commandRegistry,
  CommandError,
  type CommandDescriptor,
  type CommandEnabled,
  type CommandImpl,
  type CommandRegistry,
} from '../rv-command-registry';
import { ensureSimCommandsRegistered } from '../../../plugins/sim-controller/sim-commands';
import type { OperatorPanelConfig } from './operator-panel-model';

export const OPERATOR_PANEL_PRESS_COMMAND = 'operatorPanel.press';
export const PRESS_HOLD_DEFAULT_MS = 300;
export const PRESS_HOLD_MAX_MS = 5000;

export interface OperatorPanelPressArgs {
  /** Panel id, title or node path. Optional when the device is unique across panels. */
  panel?: string;
  /** Device signal name, label, legend or caption. */
  button: string;
  /** Push buttons: how long the input stays TRUE, ms (default 300, max 5000). */
  holdMs?: number;
  /**
   * Selector switches: the configured position value (true / false) or its legend.
   * Emergency stops: "pressed" (default) or "released".
   */
  position?: boolean | string;
}

/** The structural slice of a panel controller this command needs (the real one is lazy). */
export interface PressController {
  readonly config: OperatorPanelConfig | null;
  getSnapshot(): { readonly ready: boolean };
  write(signal: string, value: boolean): void;
  holdInput(signal: string): boolean;
  releaseInput(signal: string): void;
  isHeld(signal: string): boolean;
}

interface PanelLike {
  readonly nodePath: string;
  readonly panelId: string;
  readonly title: string;
  readonly controller: PressController;
}

type DeviceKind = 'button' | 'selector' | 'estop';

interface DeviceHit {
  panel: PanelLike;
  kind: DeviceKind;
  index: number;
  label: string;
  signal?: string;
  command?: string;
}

const norm = (s: unknown): string => String(s ?? '').trim().toLowerCase();

function panelsOf(viewer: RVViewer | undefined): readonly PanelLike[] {
  const loader = (viewer as unknown as { webOperatorPanels?: { entries?: readonly PanelLike[] } } | undefined)?.webOperatorPanels;
  return loader?.entries ?? [];
}

function matchesPanel(p: PanelLike, wanted: string): boolean {
  const w = norm(wanted);
  return norm(p.panelId) === w || norm(p.title) === w || norm(p.nodePath) === w
    || norm(p.controller.config?.title) === w;
}

/** Every device of the panels that answers to `name` (signal, label, legend, caption). */
function findDevices(panels: readonly PanelLike[], name: string): DeviceHit[] {
  const w = norm(name);
  const hits: DeviceHit[] = [];
  for (const panel of panels) {
    const cfg = panel.controller.config;
    if (!cfg) continue;
    cfg.buttons.forEach((b, index) => {
      if ([b.signal, b.label, b.legend, b.command].some((x) => x !== undefined && norm(x) === w)) {
        hits.push({ panel, kind: 'button', index, label: b.label, signal: b.signal, command: b.command });
      }
    });
    cfg.selectors.forEach((s, index) => {
      if ([s.signal, s.label, s.caption].some((x) => x !== undefined && norm(x) === w)) {
        hits.push({ panel, kind: 'selector', index, label: s.label, signal: s.signal });
      }
    });
    cfg.estops.forEach((e, index) => {
      if ([e.signal, e.label].some((x) => norm(x) === w)) {
        hits.push({ panel, kind: 'estop', index, label: e.label, signal: e.signal });
      }
    });
  }
  return hits;
}

const describeHit = (h: DeviceHit) => ({ panel: h.panel.panelId, kind: h.kind, label: h.label, ...(h.signal ? { signal: h.signal } : {}) });

/** Argument shape only — synchronous, the same text for a tooltip and a tool result. */
function argsRefusal(args: Partial<OperatorPanelPressArgs> | undefined): string | null {
  if (!args || typeof args.button !== 'string' || !args.button.trim()) return 'button is required (signal name, label or legend of the device).';
  if (args.holdMs !== undefined && args.holdMs !== null) {
    if (typeof args.holdMs !== 'number' || !Number.isFinite(args.holdMs) || args.holdMs <= 0 || args.holdMs > PRESS_HOLD_MAX_MS) {
      return `holdMs must be a number greater than 0 and at most ${PRESS_HOLD_MAX_MS}.`;
    }
  }
  return null;
}

/** Resolves the device, or the ONE reason it cannot be pressed (with the candidates in `details`). */
export function resolvePressTarget(
  viewer: RVViewer | undefined,
  args: OperatorPanelPressArgs,
): DeviceHit | { reason: string; details?: Record<string, unknown> } {
  const all = panelsOf(viewer);
  if (all.length === 0) return { reason: 'No operator panel in the loaded model.' };
  let panels = all;
  if (args.panel !== undefined && args.panel !== null && String(args.panel).trim()) {
    panels = all.filter((p) => matchesPanel(p, String(args.panel)));
    if (panels.length === 0) {
      return { reason: `Operator panel "${args.panel}" not found.`, details: { panels: all.map((p) => ({ id: p.panelId, title: p.title })) } };
    }
  }
  const hits = findDevices(panels, args.button);
  if (hits.length === 0) {
    const devices = panels.flatMap((p) => findAllDevices(p)).map(describeHit);
    return { reason: `No device "${args.button}" on ${panels.length === 1 ? `panel "${panels[0].panelId}"` : 'the operator panels'}.`, details: { devices } };
  }
  if (hits.length > 1) {
    return { reason: `"${args.button}" is ambiguous — ${hits.length} devices match. Name the device by its signal or pass panel.`, details: { candidates: hits.map(describeHit) } };
  }
  return hits[0];
}

function findAllDevices(panel: PanelLike): DeviceHit[] {
  const cfg = panel.controller.config;
  if (!cfg) return [];
  return [
    ...cfg.buttons.map((b, index) => ({ panel, kind: 'button' as const, index, label: b.label, signal: b.signal, command: b.command })),
    ...cfg.selectors.map((s, index) => ({ panel, kind: 'selector' as const, index, label: s.label, signal: s.signal })),
    ...cfg.estops.map((e, index) => ({ panel, kind: 'estop' as const, index, label: e.label, signal: e.signal })),
  ];
}

/** Signal authority (contract-signals 1 / 5): only an unforced PLC input may be written. */
function signalRefusal(viewer: RVViewer | undefined, signal: string): string | null {
  const store = viewer?.signalStore;
  if (!store || store.get(signal) === undefined) return `Signal "${signal}" is not registered in the model.`;
  const type = store.getType(signal);
  if (!type || !type.startsWith('PLCInput')) {
    return `Signal "${signal}" is ${type ? `a ${type}` : 'not a PLC input'} — an operator device may only write a PLC input; nothing was written.`;
  }
  if (store.isForced(signal)) return `Signal "${signal}" is forced — release the force first; nothing was written.`;
  return null;
}

/** Resolves when `ms` elapsed, or earlier when the model changes or the simulation resets. */
function holdFor(viewer: RVViewer | undefined, ms: number): Promise<'elapsed' | 'model-changed' | 'sim-reset'> {
  return new Promise((resolve) => {
    const offs: (() => void)[] = [];
    let done = false;
    const finish = (why: 'elapsed' | 'model-changed' | 'sim-reset') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const off of offs) { try { off(); } catch { /* listener already gone */ } }
      resolve(why);
    };
    const timer = setTimeout(() => finish('elapsed'), ms);
    const on = (viewer as unknown as { on?: (event: string, cb: () => void) => (() => void) | void } | undefined)?.on;
    if (typeof on === 'function') {
      for (const [event, why] of [['model-cleared', 'model-changed'], ['model-loaded', 'model-changed'], ['simulation-reset', 'sim-reset']] as const) {
        const off = on.call(viewer, event, () => finish(why));
        if (typeof off === 'function') offs.push(off);
      }
    }
  });
}

const createOperatorPanelPress = (registry: CommandRegistry): CommandImpl<OperatorPanelPressArgs, Record<string, unknown>> => ({
  enabled: (ctx, args): CommandEnabled => {
    if (!ctx.viewer) return { reason: 'No viewer.' };
    const refusal = argsRefusal(args);
    return refusal ? { reason: refusal } : true;
  },
  run: async ({ viewer, isCurrent, origin }, args) => {
    const loader = (viewer as unknown as { webOperatorPanels?: { whenReady?: () => Promise<void> } }).webOperatorPanels;
    await loader?.whenReady?.();
    // The model may have changed while the panels were loading: a press meant
    // for model A must never work the same-named device of model B.
    if (isCurrent && !isCurrent()) {
      throw new CommandError('The model changed while the operator panels were loading — nothing was pressed.', { button: args.button }, 'stale');
    }
    const hit = resolvePressTarget(viewer, args);
    if ('reason' in hit) throw new CommandError(hit.reason, hit.details, 'disabled');
    const controller = hit.panel.controller;
    const base = { panel: hit.panel.panelId, device: hit.label, kind: hit.kind };
    if (hit.command) {
      // contract-commands-mcp 7 exception (operatorPanel.press only): the bound
      // command is dispatched like the click of CommandPushButton — same
      // registry, no arguments, the command's own rule decides.
      if (hit.command.startsWith('sim.')) ensureSimCommandsRegistered();
      const bound = await registry.execute(hit.command, {}, { origin: origin ?? 'mcp', viewer });
      if (!bound.ok) {
        throw new CommandError(`"${hit.label}" runs the command ${hit.command}: ${bound.reason}`, { ...base, command: hit.command, ...(bound.details ?? {}) }, bound.kind);
      }
      return { ...base, command: hit.command, result: bound.value };
    }
    const signal = hit.signal!;
    const refusal = signalRefusal(viewer, signal);
    if (refusal) throw new CommandError(refusal, { ...base, signal }, 'disabled');
    if (!controller.getSnapshot().ready) {
      throw new CommandError(`Operator panel "${hit.panel.panelId}" is not ready (its signals are missing or still loading).`, base, 'disabled');
    }

    if (hit.kind === 'selector') {
      const sel = controller.config!.selectors[hit.index];
      const wanted = args.position;
      if (wanted === undefined || wanted === null || wanted === '') {
        throw new CommandError(`"${hit.label}" is a selector switch — pass position (${sel.positions.map((p) => `${p.value} = ${p.legend}`).join(', ')}).`, base, 'disabled');
      }
      const w = norm(wanted);
      const pos = sel.positions.find((p) => String(p.value) === w || norm(p.legend) === w);
      if (!pos) {
        throw new CommandError(`"${hit.label}" has no position "${wanted}".`, { ...base, positions: sel.positions }, 'disabled');
      }
      controller.write(signal, pos.value);
      return { ...base, signal, position: pos.value, legend: pos.legend, value: viewer.signalStore?.get(signal) };
    }

    if (hit.kind === 'estop') {
      // Latching device: pressed stays pressed until it is released. The value
      // follows the device's contact type exactly as EmergencyStop writes it
      // (normally closed: pressed = false, released = true).
      const normallyClosed = controller.config!.estops[hit.index].normallyClosed !== false;
      const w = args.position === undefined || args.position === null || args.position === '' ? 'pressed' : norm(args.position);
      if (w !== 'pressed' && w !== 'released') {
        throw new CommandError(`"${hit.label}" is an emergency stop — position is "pressed" or "released".`, { ...base, positions: ['pressed', 'released'] }, 'disabled');
      }
      controller.write(signal, w === 'pressed' ? !normallyClosed : normallyClosed);
      return { ...base, signal, position: w, value: viewer.signalStore?.get(signal) };
    }

    const holdMs = typeof args.holdMs === 'number' ? args.holdMs : PRESS_HOLD_DEFAULT_MS;
    // Overlapping presses of one input are refused: a shared hold would be
    // ended by the first release while the second press still runs.
    if (controller.isHeld(signal)) {
      throw new CommandError(
        `"${hit.label}" is already being pressed (${signal} is held by another press) — wait for its release; nothing was written.`,
        { ...base, signal, refusal: 'already-held' }, 'disabled',
      );
    }
    let released: 'elapsed' | 'model-changed' | 'sim-reset' | 'error' = 'error';
    let started = false;
    try {
      // holdInput itself may throw half-way (a subscriber failing on the TRUE
      // write); the finally below takes back whatever was started.
      try {
        started = controller.holdInput(signal);
      } catch (e) {
        started = true;
        throw e;
      }
      if (!started) throw new CommandError(`Operator panel "${hit.panel.panelId}" is not ready.`, base, 'disabled');
      released = await holdFor(viewer, holdMs);
    } finally {
      // Only this press's hold is released (an overlap was refused above).
      if (started) controller.releaseInput(signal);
    }
    return { ...base, signal, holdMs, released };
  },
});

/** The descriptor (testable seam: no registry side effect). */
export function createOperatorPanelCommandDescriptors(registry: CommandRegistry = commandRegistry): CommandDescriptor<never, unknown>[] {
  const operatorPanelPress = createOperatorPanelPress(registry);
  const press: CommandDescriptor<OperatorPanelPressArgs, Record<string, unknown>> = {
    id: OPERATOR_PANEL_PRESS_COMMAND,
    label: 'Press operator panel device',
    readOnly: false,
    // Runtime: like a click on the panel — `edit` class, no history, no macro line.
    scope: 'none',
    available: true,
    unavailableReason: 'Not available',
    argsSchema: { panel: 'string', button: 'string', holdMs: 'number', position: 'string' },
    eagerImpl: operatorPanelPress,
    impl: () => Promise.resolve(operatorPanelPress),
  };
  return [press] as unknown as CommandDescriptor<never, unknown>[];
}

const registered = new WeakSet<CommandRegistry>();

/** Idempotent eager registration of the operator panel commands. */
export function ensureOperatorPanelCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const d of createOperatorPanelCommandDescriptors(registry)) registry.register(d);
}
