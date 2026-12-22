// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { AddressRule } from '../import/rv-iface-signal-slots';
import type { ConnectInterface, ConnectInterfaceSignal, MqttTopicMode } from './connect-types';

export function signalInspectorView({ mode, readOnly }: { mode?: string | null; readOnly?: boolean }) {
  if (mode === 'commissioning') return 'commissioning';
  if (readOnly || mode === 'viewer' || mode === 'hmi') return 'read';
  return 'author';
}

export interface BindingPlace {
  key: string;
  label: string;
  iface: ConnectInterface;
  topic?: string;
  mode?: MqttTopicMode;
  signal: ConnectInterfaceSignal | null;
  rule: AddressRule | null;
}

export type BindingWarning = 'Duplicate symbol' | 'Changed since last browse' | 'Address required' | 'Multiple bindings';

export function needsAddress(place: BindingPlace): boolean {
  return !!place.signal && place.rule === 'required' && !place.signal.protocolAddress?.trim();
}

/** One chip per verdict. Only bound interfaces and topics contribute to the summary. */
export function summarizeBinding(places: readonly BindingPlace[] | null, warnings: readonly BindingWarning[] = []) {
  const bound = places?.filter(p => p.signal) ?? [];
  const chips = new Set(warnings);
  if (bound.some(needsAddress)) chips.add('Address required');
  if (bound.length > 1) chips.add('Multiple bindings');

  const first = bound[0];
  const interfaces = new Set(bound.map(p => p.iface.id));
  let text = 'Not bound';
  if (!places) text = 'CONNECT not connected';
  else if (!places.length) text = 'No CONNECT interfaces';
  else if (interfaces.size > 1) text = `Bound to ${interfaces.size} interfaces`;
  else if (bound.length > 1) text = `Bound to ${first.iface.id} (${bound.length} topics)`;
  else if (first) text = `Bound to ${first.iface.id}${first.topic != null ? ' (topic)' : ''}`;

  return {
    text, warnings: [...chips],
    address: bound.length === 1 ? first.signal?.protocolAddress?.trim() : undefined,
    status: !first ? 'unbound' : bound.length > 1 ? 'multiple' : 'bound',
  };
}
