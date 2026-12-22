// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { ConnectionModeController, RVConnectionMode, type ConnectionModeHost } from '../src/core/engine/rv-connection-mode';
import { RVSetSignalBool } from '../src/core/engine/rv-logic-step';
import { DEFAULT_HOLD_MS } from '../src/core/engine/rv-signal-binding-manager';
import { isSignalLiveControlled, liveControlOwners, resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { clearAllProblems } from '../src/core/hmi/problems-store';
import { BaseIndustrialInterface, type SignalDescriptor } from '../src/interfaces/base-industrial-interface';
import type { InterfaceSettings } from '../src/interfaces/interface-settings-store';
import { makeSyncFixture, node, plc } from './helpers/signal-sync-fixture';

const DT = 1 / 60;
const PATHS = ['Asset/Station1/Start', 'Asset/Station2/Start'];
const cleanups: Array<() => void> = [];

/** Real discovery, takeover and incoming-value pipeline, without a network transport. */
class PlacementInterface extends BaseIndustrialInterface {
  readonly id = 'placement-interface';
  readonly protocolName = 'Test';
  constructor(private readonly names: string[]) { super(); }
  protected async doConnect(): Promise<void> {}
  protected doDisconnect(): void {}
  protected sendSignals(): void {}
  protected async doDiscoverSignals(): Promise<SignalDescriptor[]> {
    return this.names.map(name => ({ name, type: 'bool', direction: 'output', initialValue: false }));
  }
  push(name: string, value: boolean): void {
    this.pendingIncoming.set(name, value);
    this.onFixedUpdatePre(DT);
  }
}

function rig() {
  const f = makeSyncFixture(root => {
    for (const station of ['Station1', 'Station2']) {
      node('Start', node(station, root, { LayoutObject: {} }), plc('PLCOutputBool', 'Start'));
    }
  });
  const component = new RVConnectionMode(new Object3D());
  component.Takeover = 'Signal'; component.init();
  const host: ConnectionModeHost & { connectionState: 'Connected' | 'Disconnected' } = {
    connectionState: 'Connected',
    setConnectionState(state: 'Connected' | 'Disconnected') { this.connectionState = state; },
  };
  const controller = new ConnectionModeController(host);
  const outputNames = ConnectionModeController.outputNames(f.registry);
  controller.attach(component, outputNames);
  Object.assign(f.viewer, { connectionMode: controller, setConnectionState: host.setConnectionState.bind(host) });
  cleanups.push(() => controller.clearSignalTakeover());
  const adapter = async (names: string[]) => {
    const iface = new PlacementInterface(names);
    iface.onModelLoaded({} as never, f.viewer);
    cleanups.push(() => iface.dispose());
    await iface.connect({} as InterfaceSettings);
    return iface;
  };
  const localWrite = (station: number, value: boolean) => new RVSetSignalBool(PATHS[station], value, f.store).start();
  const values = () => PATHS.map(path => f.store.getByPath(path));
  return { ...f, host, controller, outputNames, adapter, localWrite, values };
}

for (const gate of [false, true]) describe(`placement signal takeover: gate ${gate} (plan-2713, 9.6)`, () => {
  beforeEach(() => {
    vi.stubGlobal('__RV_RELEASED_GATES__', gate ? ['signals.placementLocal'] : []);
    vi.useFakeTimers(); resetSlotAuthority(); clearAllProblems();
  });
  afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    resetSlotAuthority(); clearAllProblems(); vi.useRealTimers(); vi.unstubAllGlobals();
  });

  it('takes over the registered runtime name before local consumers and releases it on disconnect', async () => {
    const r = rig();
    const names = gate ? ['Station1.Start', 'Station2.Start'] : ['Start', 'Start'];
    expect(PATHS.map(path => r.store.exactNameForPath(path))).toEqual(names);
    expect(r.outputNames).toEqual(names);
    const iface = await r.adapter([names[0]]);

    // Discovery owns Station1 before any incoming value. With the gate closed,
    // both authored copies retain the legacy shared Start signal and live gate.
    expect([...liveControlOwners(names[0])]).toEqual(['interface:placement-interface']);
    expect(isSignalLiveControlled(names[1])).toBe(!gate);
    expect(r.values()).toEqual([false, false]);
    expect(r.host.connectionState).toBe('Disconnected');
    expect(r.controller.state.mode).toBe('Simulation');

    for (const live of [true, false]) {
      iface.push(names[0], live);
      r.localWrite(0, !live);
      r.localWrite(1, !live);
      expect(r.values()).toEqual(gate ? [live, !live] : [live, live]);
      expect(r.controller.state.mode).toBe('Simulation');
    }

    iface.disconnect();
    vi.advanceTimersByTime(DEFAULT_HOLD_MS);
    expect(isSignalLiveControlled(names[0])).toBe(false);
    r.localWrite(0, true);
    expect(r.values()).toEqual([true, true]);
    r.localWrite(1, false);
    expect(r.values()).toEqual(gate ? [true, false] : [false, false]);
  });

  it('does not infer takeover from a name other than the registered runtime name', async () => {
    const r = rig();
    const unmatched = gate ? 'Start' : 'Station1.Start';
    const iface = await r.adapter([unmatched]);
    iface.push(unmatched, true);
    for (const name of r.outputNames) expect(isSignalLiveControlled(name)).toBe(false);
    expect(r.values()).toEqual([false, false]);
    r.localWrite(0, true);
    expect(r.values()).toEqual(gate ? [true, false] : [true, true]);
    expect(r.controller.state.mode).toBe('Simulation');
  });
});
