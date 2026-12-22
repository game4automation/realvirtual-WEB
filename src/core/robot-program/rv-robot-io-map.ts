// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RobotProgramRefusal, RobotSignalRef } from './rv-robot-program';

/** Read-only projection of CONNECT configuration; no dependency on its UI/store. */
export interface RobotIoInterface {
  id: string;
  type: string;
  signals?: readonly { name: string; protocolAddress: string }[];
}

export interface RobotIoMap {
  interfaceId: string;
  protocol: string;
  readonly warnings: string[];
  /** Begin another synchronous emission while retaining configuration notices. */
  resetWarnings?(): void;
  /** These two methods accept external CONNECT names, not internal references. */
  resolveOutput(signalName: string): number | undefined;
  resolveInput(signalName: string): number | undefined;
  /** Scene references cross to external names exactly here. No suffix lookup. */
  resolveSignal(address: string, direction: 'input' | 'output'): RobotSignalRef;
}

export interface RobotIoMapOptions {
  interfaces: readonly RobotIoInterface[];
  configuration: 'absent' | 'available' | 'unreachable';
  interface?: string;
  signalNameForAddress: (address: string) => string | undefined;
}

const ROBOT_PROTOCOLS = new Set([
  'universalrobots', 'kuka', 'kukarsi', 'fanuc', 'yaskawa', 'staubli', 'denso',
  'igusrebel', 'mitsubishi', 'robodk', 'wandelbotsnova', 'abbrobotstudio',
]);

/** Shared candidate rule for automatic export selection and the window picker. */
export function isRobotIoInterface(iface: RobotIoInterface): boolean {
  return ROBOT_PROTOCOLS.has(iface.type.toLowerCase());
}

/** Protocol grammar, not a trailing-digit guess. Unknown protocols stay unknown. */
export function robotIoNumber(protocol: string, address: string, direction: 'input' | 'output'): number | undefined {
  const p = protocol.toLowerCase();
  const kuka = p === 'kuka';
  if (!kuka && p !== 'universalrobots' && p !== 'fanuc') return undefined;
  const prefix = kuka ? (direction === 'output' ? 'out' : 'in') : (direction === 'output' ? 'do' : 'di');
  const match = new RegExp(`^${prefix}(\\d+)$`, 'i').exec(address);
  if (!match) return undefined;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) && n >= (kuka ? 1 : 0) ? n : undefined;
}

/** For programs using signals, several robot interfaces require an explicit id. */
export function createRobotIoMap(options: RobotIoMapOptions):
  { ok: true; map: RobotIoMap } | { ok: false; refusal: RobotProgramRefusal } {
  const candidates = options.interfaces.filter(isRobotIoInterface);
  const selected = options.interface === undefined ? (candidates.length === 1 ? candidates[0] : undefined)
    : options.interfaces.find(i => i.id === options.interface);
  if (options.interface === undefined && candidates.length > 1) {
    return { ok: false, refusal: { code: 'interface', message: 'Several CONNECT robot interfaces are configured: '
      + `${candidates.map(i => i.id).join(', ')}. Choose one in "I/O numbers from" or pass the "interface" command argument.` } };
  }
  if (options.interface !== undefined && options.configuration === 'available' && !selected) {
    return { ok: false, refusal: { code: 'interface', message: `CONNECT interface "${options.interface}" is not configured.` } };
  }
  const warnings: string[] = [];
  const warn = (message: string): void => { if (!warnings.includes(message)) warnings.push(message); };
  if (options.configuration !== 'available') {
    warn(`CONNECT IO configuration is ${options.configuration}; unresolved signals use placeholders.`);
  } else if (!selected) {
    warn(options.interfaces.length === 0
      ? 'CONNECT IO configuration contains no interfaces; unresolved signals use placeholders.'
      : 'Automatic CONNECT IO selection cannot use the configured interfaces '
        + `(${options.interfaces.map(i => `${i.id} (${i.type})`).join(', ')}): `
        + 'their protocols do not provide supported robot IO mappings; unresolved signals use placeholders.');
  }
  const number = (name: string, direction: 'input' | 'output'): number | undefined => {
    if (options.configuration !== 'available' || !selected) return undefined;
    const matches = (selected.signals ?? []).filter(s => s.name === name);
    if (matches.length !== 1) return undefined;
    return robotIoNumber(selected.type, matches[0].protocolAddress, direction);
  };
  const configurationWarnings = [...warnings];
  const map: RobotIoMap = {
    interfaceId: selected?.id ?? options.interface ?? '',
    protocol: selected && ['universalrobots', 'kuka', 'fanuc'].includes(selected.type.toLowerCase()) ? selected.type : 'unknown', warnings,
    resetWarnings: () => { warnings.splice(0, warnings.length, ...configurationWarnings); },
    resolveOutput: name => number(name, 'output'), resolveInput: name => number(name, 'input'),
    resolveSignal(address, direction) {
      // An address must be resolved exactly by the caller's identity index.
      // Even an external-looking string is never accepted as an internal name.
      const name = address.includes('#') ? options.signalNameForAddress(address) : undefined;
      let n = name === undefined ? undefined : number(name, direction);
      const resolved = n !== undefined;
      if (!resolved) {
        warn(`CONNECT ${direction} ${address} has no unique ${selected?.type ?? 'known protocol'} mapping; placeholder emitted.`);
        if (options.configuration === 'absent' && name) {
          // Unity's legacy placeholder convention is allowed ONLY without ANY
          // configuration. It is not a claim that this controller IO is mapped.
          const suffix = /(\d+)$/.exec(name);
          if (suffix && Number.isSafeInteger(Number(suffix[1]))) n = Number(suffix[1]);
        }
      }
      return { Name: resolved ? name! : `UNMAPPED_${direction === 'output' ? 'DO' : 'DI'}_${(name ?? address).replace(/[^A-Za-z0-9_]/g, '_')}`,
        ...(n === undefined ? {} : { Number: n }), Resolved: resolved };
    },
  };
  return { ok: true, map };
}
