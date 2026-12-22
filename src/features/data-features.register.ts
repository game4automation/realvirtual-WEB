// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 3
// The on-demand features of components that carry model data rather than geometry: the
// SignalConnector network and the storage locations (plan-2475). MU data stays a direct call in the
// viewer (feature-manifest-consistency reads it there). This only DEFINES them
// (each body stays a dynamic import); it exists so the viewer's
// core-feature list stays one line per group, like recipe-features.register.ts.
import type { FeatureLoader } from '../core/rv-feature-loader';

export function defineDataFeatures(features: FeatureLoader): void {
  // plan-2227: the SignalConnector (component, kernel, network) loads with the first model that has one.
  features.define({
    id: 'signal-connector',
    label: 'Signal connectors',
    authorableComponents: ['SignalConnector'],
    activation: ['component:SignalConnector', 'command:signalConnector.setMode', 'command:signalConnector.createBits'],
    origin: 'core',
    load: () => import('./signal-connector.body'),
  });
  features.define({
    id: 'conveyor', label: 'Conveyor', origin: 'core',
    description: 'Straight conveyor that transports parts along its length.',
    activation: ['component:Conveyor'], authorableComponents: ['Conveyor'],
    load: () => import('./conveyor.body'),
  });
  features.define({
    id: 'turntable', label: 'Turntable', origin: 'core',
    description: 'Rotating platform that re-routes parts 90° between conveyor sides.',
    activation: ['component:Turntable'], authorableComponents: ['Turntable'],
    load: () => import('./turntable.body'),
  });
  features.define({
    id: 'chain-transfer', label: 'Chain transfer', origin: 'core',
    description: 'Chain transfer that lifts parts and moves them 90° sideways to a parallel line.',
    activation: ['component:ChainTransferUnit'], authorableComponents: ['ChainTransferUnit'],
    load: () => import('./chain-transfer.body'),
  });
  features.define({
    id: 'overhead-conveyor', label: 'Overhead conveyor', origin: 'core',
    description: 'Circulating overhead-conveyor chain: N carriers on a closed rv_extras.Path.',
    activation: ['component:OverheadConveyor'], authorableComponents: ['OverheadConveyor'],
    load: () => import('./overhead-conveyor.body'),
  });
  // Source/Sink: engine-owned, plan-2667 D9 alpha; eager shells in behaviors.ts.
  features.define({
    id: 'library-component-diagnose', label: 'Library component diagnostics', origin: 'core',
    activation: ['scene:ready'],
    load: () => import('./library-component-diagnose.body'),
  });
  features.define({
    id: 'integrated-reference', label: 'Integrated reference', origin: 'core',
    activation: ['component:IntegratedReference'],
    load: () => import('./integrated-reference.body'),
  });
  features.define({
    id: 'storage',
    label: 'Storage locations',
    origin: 'core',
    activation: ['component:StorageLocations', 'component:StorageLocation', 'component:StorageTransfer'],
    authorableComponents: ['StorageLocations', 'StorageLocation', 'StorageTransfer'],
    load: () => import('./storage.body'),
  });
}
