// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Interface kind helpers (vendor preset, Sparkplug B, SEW UDP) without any UI.
 *
 * A leaf module on purpose: the signal ops reach it from the embed runtime graph
 * (rv-sim-realtime -> connect-store -> connect-signal-ops), so it must stay plain
 * TypeScript without React, MUI or a .tsx import (embed-lazy-core-imports guard).
 */

import { getAvailableInterfaceTypes, getConnectInterfaceTypeDefaults } from './connect-state';
import type { ConnectInterface } from './connect-types';

export type InterfaceIdentity = Pick<ConnectInterface, 'type' | 'id' | 'topics'> & { preset?: unknown; catalogKey?: unknown };

/** Older configs persist no preset marker; nextInterfaceId encodes it in the id. */
export function interfacePreset(iface: InterfaceIdentity): string | undefined {
  if (typeof iface.preset === 'string' && iface.preset.trim()) return iface.preset.trim();
  if (typeof iface.catalogKey === 'string' && iface.catalogKey.startsWith(`${iface.type}:`)) {
    const marker = iface.catalogKey.slice(iface.type.length + 1);
    if (marker.trim()) return marker;
  }
  // Mixed legacy MQTT configurations stay MQTT and show the migration hint.
  if (iface.type === 'MQTT' && iface.topics?.length
    && iface.topics.every(t => t.mode === 'SparkplugB')) return 'SparkplugB';
  return [...getAvailableInterfaceTypes(), ...getConnectInterfaceTypeDefaults()]
    .find(d => d.type === iface.type && d.preset && d.preset !== 'SparkplugB'
      && iface.id.startsWith(`${d.preset.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-`))?.preset;
}

export function isSparkplugInterface(iface: InterfaceIdentity): boolean {
  return iface.type === 'MQTT' && interfacePreset(iface) === 'SparkplugB';
}

export function isSewUdpInterface(iface: InterfaceIdentity): boolean {
  return iface.type === 'Udp' && interfacePreset(iface) === 'SEW-UDP';
}
