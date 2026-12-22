// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Reconciliation and binding need the model at startup. Keep protocol matching in rv-plc-automap.
import { collectPlantInternalSignals } from '../engine/rv-plant-internal-signals';

/** The six PLC signal component types (`SIGNAL_TYPES`). */
export const PLC_SIGNAL_KINDS = [
  'PLCOutputBool', 'PLCInputBool', 'PLCOutputFloat', 'PLCInputFloat', 'PLCOutputInt', 'PLCInputInt',
] as const;

/** One PLC signal of the loaded model. */
export interface ModelPlcSignal {
  plantInternalWriter?: string;
  /** RUNTIME signal name (= SignalStore key). */
  name: string;
  /**
   * The PERSISTED, asset-local symbol (`rv_extras.<Type>.Name`, plan-589).
   * Equal to {@link name} for an authored signal — those stay raw — and the
   * unscoped leaf name for a generated one (`Flow.Run` vs. `Conv.Flow.Run`).
   */
  localName: string;
  /** Component type, e.g. `PLCOutputBool`. */
  type: string;
  /** GLB comment (`rv_extras.<Type>.Comment`), may carry the `<address> · ` prefix. */
  comment?: string;
  /**
   * PLC data type as the source names it (`BOOL`, `DINT`, `REAL`), read from
   * `rv_extras.<Type>.OriginDataType`.
   */
  originDataType?: string;
  /**
   * Legacy address from the Unity-side `rv_extras.<Type>.Metadata` (plan-589 F9), already
   * extracted by {@link readMetadataAddress}. Read only by the "Adopt legacy addresses" action,
   * and only where it parses as an address of the target protocol.
   */
  metadataAddress?: string;
  /** Node path, for diagnostics. */
  path?: string;
}

/**
 * Unity `Metadata` keys that carry a communication address, in priority order.
 *
 * One list for every protocol realvirtual for Unity writes: an S7 `Address`, a PLCSIM/TIA
 * `TagName`, a Modbus register, a KEBA variable, a device address. They are READ here for all
 * protocols and ADOPTED only where the value parses for the interface at hand, so a Modbus
 * address in a GLB can never end up as an S7 address.
 */
export const LEGACY_METADATA_ADDRESS_KEYS: readonly string[] = [
  'Address', 'TagName', 'ModbusAddress', 'KebaVariable', 'DeviceAddress',
];

/**
 * The legacy address inside a Unity `Metadata` field, in BOTH shapes it occurs in.
 *
 * Unity serialises its metadata either as a LIST of `{Key, Value}` pairs or as a plain object
 * `{Key: Value}`, depending on the exporter version — and a reader that knows only one of the two
 * silently finds nothing in half the files. Keys are matched case-insensitively; the first key of
 * {@link LEGACY_METADATA_ADDRESS_KEYS} that carries a non-empty string wins.
 */
export function readMetadataAddress(metadata: unknown): string | null {
  if (metadata === null || typeof metadata !== 'object') return null;
  const found = new Map<string, string>();
  const put = (key: unknown, value: unknown): void => {
    if (typeof key !== 'string') return;
    const text = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
    if (!text) return;
    const lower = key.trim().toLowerCase();
    if (!found.has(lower)) found.set(lower, text);
  };
  if (Array.isArray(metadata)) {
    for (const row of metadata) {
      if (row === null || typeof row !== 'object') continue;
      const entry = row as Record<string, unknown>;
      // `{Key, Value}` as Unity writes it; `{key, value}` after a camelCasing serialiser.
      put(entry['Key'] ?? entry['key'], entry['Value'] ?? entry['value']);
    }
  } else {
    for (const [key, value] of Object.entries(metadata as Record<string, unknown>)) put(key, value);
  }
  for (const key of LEGACY_METADATA_ADDRESS_KEYS) {
    const hit = found.get(key.toLowerCase());
    if (hit) return hit;
  }
  return null;
}

/**
 * Strip the double quotes around every dotted segment (`"FG01_P_Camera".bEnable`
 * → `FG01_P_Camera.bEnable`, `"DB"."M"` → `DB.M`) and trim. Case is preserved:
 * TIA names are case-sensitive and PLCSIM matches ordinally.
 */
export function normaliseTagName(name: string): string {
  return name.trim().replace(/"/g, '').trim();
}

/** The two viewer members {@link collectModelPlcSignals} reads (structural, no viewer import). */
export interface AutoMapViewerLike {
  registry: {
    getAll<T = unknown>(type: string): { path: string; instance: T }[];
    getNode(path: string): { name: string; userData: Record<string, unknown> } | null;
  } | null;
}

/**
 * Collect every PLC signal of the loaded model with its GLB comment.
 *
 * Reads `NodeRegistry` entries written by `registerSignal()` and the comment
 * from the node's own `userData.realvirtual.<Type>.Comment` so PLC fallback
 * text cannot be mistaken for an authored comment.
 */
export function collectModelPlcSignals(viewer: AutoMapViewerLike | null | undefined): ModelPlcSignal[] {
  const registry = viewer?.registry;
  if (!registry) return [];
  const out: ModelPlcSignal[] = [];
  const plant = collectPlantInternalSignals(viewer);
  for (const type of PLC_SIGNAL_KINDS) {
    for (const { path, instance } of registry.getAll<{ signalName?: string }>(type)) {
      const node = registry.getNode(path);
      const rv = node?.userData?.realvirtual as Record<string, Record<string, unknown> | undefined> | undefined;
      const extras = rv?.[type];
      const local = (extras?.['Name'] as string | undefined) || node?.name;
      // The registry entry carries the RUNTIME name `registerSignal` resolved
      // (scoped for a generated signal); the extras carry the asset-local one.
      const name = instance?.signalName || local;
      if (!name) continue;
      const comment = extras?.['Comment'];
      const originDataType = extras?.['OriginDataType'];
      // plan-589 F9: the Unity import's own address record, read for the legacy seed only.
      const metadataAddress = readMetadataAddress(extras?.['Metadata']);
      out.push({
        name, localName: local ?? name, type, path,
        ...(plant.has(name) ? { plantInternalWriter: plant.get(name)!.writer } : {}),
        ...(typeof comment === 'string' && comment ? { comment } : {}),
        ...(typeof originDataType === 'string' && originDataType ? { originDataType } : {}),
        ...(metadataAddress ? { metadataAddress } : {}),
      });
    }
  }
  return out;
}

/** On-demand lookup for a CONNECT bind/drag payload. */
export function plantInternalWriterFor(viewer: AutoMapViewerLike | null | undefined, name: string): string | undefined {
  return collectModelPlcSignals(viewer).find(signal => signal.name === name)?.plantInternalWriter;
}
