// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * operator-panel-press-command.test.tsx — plan-2337 Phase 1: `operatorPanel.press`
 * works a WebOperatorPanel device the way an operator does, through the panel's
 * own controller and writer, and refuses what an operator command must not do.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { OperatorPanel, OperatorPanelController, type OperatorPanelConfig } from '../src/core/hmi/operator-devices';
import { CommandRegistry, type ExecuteResult } from '../src/core/hmi/rv-command-registry';
import {
  createOperatorPanelCommandDescriptors,
  OPERATOR_PANEL_PRESS_COMMAND,
} from '../src/core/hmi/operator-devices/operator-panel-commands';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { createSimCommandDescriptors } from '../src/plugins/sim-controller/sim-commands';
import { _resetAiClicksForTest, setAiClicks } from '../src/core/hmi/ai-click-choreography-store';
import { BaseIndustrialInterface, type SignalDescriptor } from '../src/interfaces/base-industrial-interface';
import type { RVViewer } from '../src/core/rv-viewer';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import type { InterfaceSettings } from '../src/interfaces/interface-settings-store';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));
vi.mock('../src/core/hmi/panel-anchor-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/panel-anchor-store')>(),
  getRecentAnchorPoint: () => null,
}));

const CONFIG: OperatorPanelConfig = {
  version: 1, id: 'station', title: 'Station', columns: 3,
  buttons: [
    { label: 'Acknowledge', legend: 'ACK', capColor: 'blue', signal: 'BT_Ack', row: 1, col: 1 },
    { label: 'Auto start', capColor: 'green', signal: 'BT_AutoStart', row: 1, col: 2 },
    { label: 'Lamp test', capColor: 'white', signal: 'BT_LampTest', row: 1, col: 3 },
    { label: 'Duplicate', capColor: 'white', signal: 'BT_Dup1', row: 2, col: 1 },
    { label: 'Duplicate', capColor: 'white', signal: 'BT_Dup2', row: 2, col: 2 },
    { label: 'Reset', capColor: 'white', command: 'sim.reset', row: 2, col: 3 },
    { label: 'Lamp out', capColor: 'white', signal: 'LAMP_Out', row: 3, col: 1 },
  ],
  selectors: [{
    label: 'Mode', variant: 'knob', signal: 'SS_Auto', row: 3, col: 2,
    positions: [{ legend: 'HAND', value: false }, { legend: 'AUTO', value: true }],
  }],
  estops: [{ label: 'Emergency stop', signal: 'ES_1', row: 3, col: 3 }],
  stackLight: [],
  status: [{ kind: 'idle', tone: 'neutral', text: 'READY' }],
};

const INPUTS = ['BT_Ack', 'BT_AutoStart', 'BT_LampTest', 'BT_Dup1', 'BT_Dup2', 'SS_Auto', 'ES_1'];

class Events {
  private readonly map = new Map<string, Set<() => void>>();
  on(event: string, cb: () => void): () => void {
    const set = this.map.get(event) ?? new Set();
    set.add(cb); this.map.set(event, set);
    return () => { set.delete(cb); };
  }
  emit(event: string): void { for (const cb of [...(this.map.get(event) ?? [])]) cb(); }
  count(event: string): number { return this.map.get(event)?.size ?? 0; }
}

function setup() {
  const store = new SignalStore();
  for (const name of INPUTS) store.register(name, `Signals/${name}`, name === 'ES_1', 'PLCInputBool');
  store.register('LAMP_Out', 'Signals/LAMP_Out', false, 'PLCOutputBool');
  const events = new Events();
  const controller = new OperatorPanelController(CONFIG, { id: 'web-operator-panel:Station/Panel' });
  const entries = [{ nodePath: 'Station/Panel', panelId: 'station', title: 'Station', controller }];
  const viewer = {
    signalStore: store,
    simTime: 0,
    getPlugin: () => undefined,
    modes: { activeMode: 'hmi' },
    on: (e: string, cb: () => void) => events.on(e, cb),
    webOperatorPanels: { entries, whenReady: () => Promise.resolve() },
  };
  controller.start(viewer as never);
  const registry = new CommandRegistry();
  for (const d of createOperatorPanelCommandDescriptors(registry)) registry.register(d);
  for (const d of createSimCommandDescriptors()) registry.register(d);
  const press = (args: Record<string, unknown>) => registry.execute(OPERATOR_PANEL_PRESS_COMMAND, args, { origin: 'mcp', viewer: viewer as never });
  return { store, events, controller, viewer, registry, press };
}

const reason = (r: ExecuteResult) => (r.ok ? '' : r.reason);

beforeEach(() => { vi.useRealTimers(); });
afterEach(() => { cleanup(); _resetAiClicksForTest(); vi.useRealTimers(); });

/** Lets the command's awaits run without moving the fake clock. */
const flush = () => vi.advanceTimersByTimeAsync(0);

describe('plan-2337 operatorPanel.press — push buttons', () => {
  it('presses by signal name: TRUE for exactly holdMs on the controlled clock, then FALSE', async () => {
    vi.useFakeTimers();
    const { store, press } = setup();
    const seen: boolean[] = [];
    store.subscribe('BT_Ack', (v) => seen.push(v as boolean));
    const p = press({ button: 'BT_Ack', holdMs: 1000 });
    await flush();
    expect(store.getBool('BT_Ack')).toBe(true);          // TRUE at once
    await vi.advanceTimersByTimeAsync(999);
    expect(store.getBool('BT_Ack')).toBe(true);          // still TRUE right before the end
    await vi.advanceTimersByTimeAsync(1);
    expect(store.getBool('BT_Ack')).toBe(false);         // FALSE at holdMs
    const r = await p;
    expect(r.ok).toBe(true);
    expect(seen).toEqual([true, false]);
    expect(r.ok && r.value).toMatchObject({ signal: 'BT_Ack', holdMs: 1000, released: 'elapsed', panel: 'station' });
  });

  it('holds exactly 300 ms without holdMs (the default)', async () => {
    vi.useFakeTimers();
    const { store, press } = setup();
    const p = press({ button: 'BT_Ack' });
    await flush();
    expect(store.getBool('BT_Ack')).toBe(true);
    await vi.advanceTimersByTimeAsync(299);
    expect(store.getBool('BT_Ack')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.getBool('BT_Ack')).toBe(false);
    const r = await p;
    expect(r.ok && r.value).toMatchObject({ holdMs: 300, released: 'elapsed' });
  });

  it('refuses an overlapping press of the same input — the running press keeps its hold', async () => {
    vi.useFakeTimers();
    const { store, controller, press } = setup();
    const p1 = press({ button: 'BT_Ack', holdMs: 1000 });
    await flush();
    const p2 = press({ button: 'BT_Ack', holdMs: 100 });
    await flush();
    await vi.advanceTimersByTimeAsync(100);
    expect(store.getBool('BT_Ack')).toBe(true);          // the second press did not end the first
    expect(controller.isHeld('BT_Ack')).toBe(true);
    const r2 = await p2;
    expect(r2.ok).toBe(false);
    expect(!r2.ok && r2.kind).toBe('disabled');
    expect(reason(r2)).toMatch(/already being pressed/);
    expect(!r2.ok && r2.details?.refusal).toBe('already-held');
    await vi.advanceTimersByTimeAsync(900);
    expect((await p1).ok).toBe(true);
    expect(store.getBool('BT_Ack')).toBe(false);
  });

  it('refuses when the model changed while the panels were loading — nothing is pressed in the new model', async () => {
    const { store, viewer, press } = setup();
    let ready!: () => void;
    const v = viewer as unknown as { documentOpenId: number; webOperatorPanels: { whenReady: () => Promise<void> } };
    v.documentOpenId = 1;
    v.webOperatorPanels.whenReady = () => new Promise<void>((resolve) => { ready = resolve; });
    const writes = vi.fn();
    store.subscribe('BT_Ack', writes);
    const p = press({ button: 'BT_Ack', holdMs: 5 });
    await vi.waitFor(() => expect(ready).toBeTypeOf('function'));
    v.documentOpenId = 2;                                 // model B replaces model A meanwhile
    ready();
    const r = await p;
    expect(r.ok).toBe(false);
    expect(!r.ok && r.kind).toBe('stale');
    expect(writes).not.toHaveBeenCalled();
  });

  it('presses by label and by legend (case-insensitive)', async () => {
    const { store, press } = setup();
    const seen: string[] = [];
    store.subscribe('BT_AutoStart', (v) => seen.push(`auto:${v}`));
    store.subscribe('BT_Ack', (v) => seen.push(`ack:${v}`));
    expect((await press({ button: 'auto start', holdMs: 5 })).ok).toBe(true);
    expect((await press({ button: 'ack', holdMs: 5 })).ok).toBe(true);
    expect(seen).toEqual(['auto:true', 'auto:false', 'ack:true', 'ack:false']);
  });

  it('refuses an ambiguous label with the candidate list and writes nothing', async () => {
    const { store, press } = setup();
    const writes = vi.fn();
    store.subscribe('BT_Dup1', writes); store.subscribe('BT_Dup2', writes);
    const r = await press({ button: 'Duplicate' });
    expect(r.ok).toBe(false);
    expect(reason(r)).toMatch(/ambiguous/);
    expect(!r.ok && r.details?.candidates).toHaveLength(2);
    expect(writes).not.toHaveBeenCalled();
  });

  it('refuses holdMs above 5000 before anything runs', async () => {
    const { press } = setup();
    const r = await press({ button: 'BT_Ack', holdMs: 6000 });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.kind).toBe('disabled');
  });

  it('runs the command of a command-bound button through the registry (G5 revised) — pressing Reset dispatches sim.reset with the origin of the press', async () => {
    const { press, registry } = setup();
    const executed: { id: string; origin: string; ok: boolean }[] = [];
    const off = registry.onExecuted((e) => executed.push({ id: e.id, origin: e.origin, ok: e.result.ok }));
    const r = await press({ button: 'Reset' });
    off();
    // sim.reset is dispatched first (inside the press), then the press reports.
    expect(executed.map((e) => e.id)).toEqual(['sim.reset', OPERATOR_PANEL_PRESS_COMMAND]);
    expect(executed[0].origin).toBe('mcp');
    // The press succeeds exactly when the bound command did — its rule decides, not the press.
    expect(r.ok).toBe(executed[0].ok);
    if (r.ok) expect((r.value as { command?: string }).command).toBe('sim.reset');
    else expect(reason(r)).toContain('sim.reset');
    // contract-commands-mcp 7 exception: the classes are unchanged, press stays edit.
    expect(commandClassOf(registry.get(OPERATOR_PANEL_PRESS_COMMAND)!)).toBe('edit');
    expect(commandClassOf(registry.get('sim.reset')!)).toBe('sim');
  });


  it('presses, releases and acknowledges the emergency stop through press (G1 revised)', async () => {
    const { store, press } = setup();
    const seen: string[] = [];
    store.subscribe('ES_1', (v) => seen.push(`es:${v}`));
    store.subscribe('BT_Ack', (v) => seen.push(`ack:${v}`));
    expect(store.getBool('ES_1')).toBe(true);                        // normally closed, released
    const pressed = await press({ button: 'Emergency stop' });
    expect(pressed.ok).toBe(true);
    expect(store.getBool('ES_1')).toBe(false);                       // latched: stays pressed
    const released = await press({ button: 'ES_1', position: 'released' });
    expect(released.ok).toBe(true);
    expect(store.getBool('ES_1')).toBe(true);
    expect((await press({ button: 'Acknowledge', holdMs: 5 })).ok).toBe(true);
    expect(seen).toEqual(['es:false', 'es:true', 'ack:true', 'ack:false']);
  });

  it('refuses an unknown emergency stop position and writes nothing', async () => {
    const { store, press } = setup();
    const writes = vi.fn();
    store.subscribe('ES_1', writes);
    const r = await press({ button: 'Emergency stop', position: 'AUTO' });
    expect(r.ok).toBe(false);
    expect(reason(r)).toMatch(/"pressed" or "released"/);
    expect(writes).not.toHaveBeenCalled();
  });

  it('refuses a device wired to a PLC OUTPUT and writes nothing (contract-signals 1)', async () => {
    const { store, press } = setup();
    const writes = vi.fn();
    store.subscribe('LAMP_Out', writes);
    const r = await press({ button: 'Lamp out' });
    expect(r.ok).toBe(false);
    expect(reason(r)).toMatch(/PLCOutputBool/);
    expect(writes).not.toHaveBeenCalled();
  });

  it('refuses a forced signal and leaves the force alone (contract-signals 5)', async () => {
    const { store, press } = setup();
    store.forceSignal('BT_LampTest', false);
    const r = await press({ button: 'Lamp test' });
    expect(r.ok).toBe(false);
    expect(reason(r)).toMatch(/forced/);
    expect(store.isForced('BT_LampTest')).toBe(true);
    expect(store.getBool('BT_LampTest')).toBe(false);
  });
});

describe('plan-2337 operatorPanel.press — release guarantee', () => {
  it('releases on a simulation reset', async () => {
    const { store, events, press } = setup();
    const p = press({ button: 'BT_Ack', holdMs: 4000 });
    await vi.waitFor(() => expect(store.getBool('BT_Ack')).toBe(true));
    events.emit('simulation-reset');
    const r = await p;
    expect(r.ok && r.value).toMatchObject({ released: 'sim-reset' });
    expect(store.getBool('BT_Ack')).toBe(false);
    expect(events.count('simulation-reset')).toBe(0);
  });

  it('releases on a model change (the controller stop releases, the press returns)', async () => {
    const { store, events, controller, press } = setup();
    const p = press({ button: 'BT_Ack', holdMs: 4000 });
    await vi.waitFor(() => expect(store.getBool('BT_Ack')).toBe(true));
    controller.stop();
    expect(store.getBool('BT_Ack')).toBe(false);
    events.emit('model-cleared');
    const r = await p;
    expect(r.ok && r.value).toMatchObject({ released: 'model-changed' });
    expect(controller.isHeld('BT_Ack')).toBe(false);
  });

  it('takes back a press whose TRUE write throws half-way (a failing subscriber)', async () => {
    const { store, controller, press } = setup();
    let armed = true;
    store.subscribe('BT_Ack', (v) => { if (v === true && armed) { armed = false; throw new Error('subscriber failed'); } });
    const r = await press({ button: 'BT_Ack', holdMs: 4000 });
    expect(r.ok).toBe(false);
    expect(reason(r)).toMatch(/subscriber failed/);
    expect(store.getBool('BT_Ack')).toBe(false);
    expect(controller.isHeld('BT_Ack')).toBe(false);
    expect(controller.getSnapshot().held?.BT_Ack).toBeUndefined();
    // The input is free again: the next press works.
    expect((await press({ button: 'BT_Ack', holdMs: 5 })).ok).toBe(true);
  });

  it('releases when the hold fails (error path)', async () => {
    const { store, viewer, press } = setup();
    (viewer as { on: unknown }).on = () => { throw new Error('event channel broken'); };
    const r = await press({ button: 'BT_Ack', holdMs: 10 });
    expect(r.ok).toBe(false);
    expect(reason(r)).toMatch(/event channel broken/);
    expect(store.getBool('BT_Ack')).toBe(false);
  });
});

describe('plan-2337 operatorPanel.press — selector, path and visibility', () => {
  it('turns a selector to a position by value and by legend', async () => {
    const { store, press } = setup();
    expect((await press({ button: 'Mode', position: true })).ok).toBe(true);
    expect(store.getBool('SS_Auto')).toBe(true);
    expect((await press({ button: 'Mode', position: 'hand' })).ok).toBe(true);
    expect(store.getBool('SS_Auto')).toBe(false);
    const bad = await press({ button: 'Mode', position: 'off' });
    expect(bad.ok).toBe(false);
  });

  it('works with the panel window NOT mounted', async () => {
    const { store, press } = setup();
    expect(document.querySelector('[data-part="device-grid"]')).toBeNull();
    expect((await press({ button: 'BT_LampTest', holdMs: 5 })).ok).toBe(true);
    expect(store.getBool('BT_LampTest')).toBe(false);
  });

  it('a real click on the rendered device and the command write the same sequence through the SAME writer (contract-signals 6)', async () => {
    const { store, controller, viewer, press } = setup();
    render(
      <ThemeProvider theme={rvDarkTheme}>
        <OperatorPanel viewer={viewer as never} panelId="station" source={controller} title="Station" />
      </ThemeProvider>,
    );
    const writersOf = () => [...new Set(store.getWriterInventory().filter((w) => w.signal === 'BT_Ack').map((w) => `${w.writerKind}:${w.writerId}`))];
    const seen: boolean[] = [];
    store.subscribe('BT_Ack', (v) => seen.push(v as boolean));

    // UI path: press and release the rendered button.
    const button = await screen.findByRole('button', { name: 'Acknowledge' });
    await vi.waitFor(() => expect(button).not.toBeDisabled());
    store.resetWriterInventory();
    fireEvent.pointerDown(button);
    expect(store.getBool('BT_Ack')).toBe(true);
    fireEvent.pointerUp(button);
    expect(store.getBool('BT_Ack')).toBe(false);
    const uiSeq = seen.splice(0);
    const uiWriters = writersOf();

    // Command path.
    store.resetWriterInventory();
    expect((await press({ button: 'BT_Ack', holdMs: 5 })).ok).toBe(true);
    const cmdSeq = seen.splice(0);
    const cmdWriters = writersOf();

    expect(uiSeq).toEqual([true, false]);
    expect(cmdSeq).toEqual(uiSeq);
    expect(uiWriters).toEqual(['hmi:hmi:web-operator-panel:Station/Panel']);
    expect(cmdWriters).toEqual(uiWriters);
  });

  it('is a runtime command: no history step, never a macro line, edit class', () => {
    const [d] = createOperatorPanelCommandDescriptors();
    expect(d.undoLabel).toBeUndefined();
    expect(d.macro).toBeUndefined();
    expect(d.readOnly).toBe(false);
    expect(commandClassOf(d)).toBe('edit');
  });

  it('Tab releases Space while a touch and an MCP press still own the same input', async () => {
    const { store, controller, viewer, press } = setup();
    render(<ThemeProvider theme={rvDarkTheme}>
      <OperatorPanel viewer={viewer as never} panelId="station" source={controller} title="Station" />
      <button>Next</button>
    </ThemeProvider>);
    const a = await screen.findByRole('button', { name: 'Acknowledge' });
    const b = screen.getByRole('button', { name: 'Next' });
    vi.useFakeTimers();
    a.focus();
    fireEvent.keyDown(a, { key: ' ' });
    fireEvent.pointerDown(a, { pointerType: 'touch', pointerId: 7 });
    let remote!: Promise<ExecuteResult>;
    await act(async () => { remote = press({ button: 'BT_Ack', holdMs: 300 }); await flush(); });
    fireEvent.keyDown(a, { key: 'Tab' });
    b.focus();
    fireEvent.keyUp(b, { key: ' ' });
    expect(store.getBool('BT_Ack')).toBe(true);
    fireEvent.pointerUp(a, { pointerType: 'touch', pointerId: 7 });
    expect(store.getBool('BT_Ack')).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); expect((await remote).ok).toBe(true); });
    expect(store.getBool('BT_Ack')).toBe(false);
  });

  it('shows the held state on the device while "Show AI clicks" is on', async () => {
    const { store, controller, viewer, press } = setup();
    setAiClicks(true);
    render(
      <ThemeProvider theme={rvDarkTheme}>
        <OperatorPanel viewer={viewer as never} panelId="station" source={controller} title="Station" />
      </ThemeProvider>,
    );
    await screen.findByRole('button', { name: 'Acknowledge' });
    vi.useFakeTimers();
    let p!: Promise<ExecuteResult>;
    await act(async () => { p = press({ button: 'BT_Ack', holdMs: 300 }); await flush(); });
    // Held on the controlled clock: signal AND DOM confirmed before any release can run.
    expect(store.getBool('BT_Ack')).toBe(true);
    expect(document.querySelector('[data-remote-press="held"]')).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(300); await p; });
    expect(store.getBool('BT_Ack')).toBe(false);
    expect(document.querySelector('[data-remote-press="held"]')).toBeNull();
  });

  it('shows nothing extra while "Show AI clicks" is off — the press still works', async () => {
    const { store, controller, viewer, press } = setup();
    setAiClicks(false);
    render(
      <ThemeProvider theme={rvDarkTheme}>
        <OperatorPanel viewer={viewer as never} panelId="station" source={controller} title="Station" />
      </ThemeProvider>,
    );
    await screen.findByRole('button', { name: 'Acknowledge' });
    vi.useFakeTimers();
    let p!: Promise<ExecuteResult>;
    await act(async () => { p = press({ button: 'BT_Ack', holdMs: 150 }); await flush(); });
    expect(store.getBool('BT_Ack')).toBe(true);
    expect(controller.isHeld('BT_Ack')).toBe(true);
    expect(document.querySelector('[data-remote-press="held"]')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(150); await p; });
    expect(store.getBool('BT_Ack')).toBe(false);
  });
});

/** A test transport: the outgoing side of a live PLC interface (what CONNECT forwards to the PLC). */
class PlcTestTransport extends BaseIndustrialInterface {
  readonly id = 'press-test-plc';
  readonly protocolName = 'test';
  readonly sent: Record<string, boolean | number>[] = [];
  protected async doConnect(): Promise<void> {}
  protected doDisconnect(): void {}
  protected async doDiscoverSignals(): Promise<SignalDescriptor[]> {
    return [{ name: 'BT_Ack', direction: 'input', type: 'bool', initialValue: false }];
  }
  protected sendSignals(signals: Record<string, boolean | number>): void { this.sent.push({ ...signals }); }
  syncNow(): void { this.completeInitialSync(); }
}

describe('plan-2337 operatorPanel.press — external PLC', () => {
  it('reaches an active external PLC as a PLC input: TRUE, then FALSE on the transport', async () => {
    const { store, press } = setup();
    const transport = new PlcTestTransport();
    const ifaceViewer = {
      signalStore: store, emit: () => {}, setConnectionState: () => {},
      signalBindingManager: { feedbackEvaluationVersion: 0, feedbackReconcileReady: true, feedbackLiveVersion: 0, collectFeedbackLevels: () => {} },
    } as unknown as RVViewer;
    transport.onModelLoaded({} as LoadResult, ifaceViewer);
    await transport.connect({} as InterfaceSettings);
    transport.syncNow();
    transport.sent.length = 0;
    try {
      vi.useFakeTimers();
      const p = press({ button: 'BT_Ack', holdMs: 300 });
      await flush();
      transport.onFixedUpdatePost(0.02);                  // the interface's send cycle
      await vi.advanceTimersByTimeAsync(300);
      transport.onFixedUpdatePost(0.02);
      expect((await p).ok).toBe(true);
      expect(transport.sent.filter((b) => 'BT_Ack' in b)).toEqual([{ BT_Ack: true }, { BT_Ack: false }]);
    } finally {
      transport.dispose();
    }
  });
});
