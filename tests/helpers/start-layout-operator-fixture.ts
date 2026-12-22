// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { startLayoutFixture } from './start-layout-fixture';
import { RVWebOperatorPanel, WEB_OPERATOR_PANEL_TYPE } from '../../src/core/engine/rv-web-operator-panel';
import { WebOperatorPanelHost } from '../../src/core/engine/rv-web-operator-panel-host';
import { SignalStore } from '../../src/core/engine/rv-signal-store';

export async function startLayoutOperatorFixture() {
  const fixture = await startLayoutFixture();
  const { target, loaded, viewer } = fixture;
  const config = JSON.stringify({ version: 1, id: 'identity-controls', title: 'Controls', buttons: [] });
  target.userData.realvirtual = { WebOperatorPanel: { Config: config } };
  const component = new RVWebOperatorPanel(target);
  component.Config = config;
  loaded.registry.register(WEB_OPERATOR_PANEL_TYPE, 'Cell/Target', component);
  component.init();
  const host = new WebOperatorPanelHost({ registry: loaded.registry, signalStore: new SignalStore(), connectionMode: null });
  Object.assign(viewer, { webOperatorPanels: host });
  host.reset();
  await host.ready();
  return { ...fixture, host, component };
}
