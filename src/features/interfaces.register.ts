// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import type { InterfaceManager } from '../interfaces/interface-manager';

/** Protocol metadata stays available before any adapter body is loaded. */
export const INTERFACE_FEATURES = [
  { featureId: 'interface-mqtt', interfaceId: 'mqtt', protocolName: 'MQTT' },
  { featureId: 'interface-twincat-hmi', interfaceId: 'twincat-hmi', protocolName: 'TwinCAT HMI (Beckhoff)' },
  { featureId: 'interface-ctrlx', interfaceId: 'ctrlx', protocolName: 'ctrlX (Bosch Rexroth)' },
] as const;

/** Declare on-demand interface features after the manager is registered, before model loading. */
export function registerInterfaceFeatures(viewer: RVViewer): void {
  const manager = viewer.getPlugin<InterfaceManager>('interface-manager');
  for (const declaration of INTERFACE_FEATURES) manager?.declareInterface(declaration);

  viewer.features.define({
    id: INTERFACE_FEATURES[0].featureId,
    label: INTERFACE_FEATURES[0].protocolName,
    activation: ['command:interface.connect'],
    origin: 'core',
    load: () => import('./interface-mqtt.body'),
  });
  viewer.features.define({
    id: INTERFACE_FEATURES[1].featureId,
    label: INTERFACE_FEATURES[1].protocolName,
    activation: ['command:interface.connect'],
    origin: 'core',
    load: () => import('./interface-twincat-hmi.body'),
  });
  viewer.features.define({
    id: INTERFACE_FEATURES[2].featureId,
    label: INTERFACE_FEATURES[2].protocolName,
    activation: ['command:interface.connect'],
    origin: 'core',
    load: () => import('./interface-ctrlx.body'),
  });
}
