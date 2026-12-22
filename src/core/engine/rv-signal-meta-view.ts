// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalStore } from './rv-signal-store';
import type { UnitDef } from './rv-units';
import type { SignalSourceRef } from './rv-signal-provider';

/** Compatibility view. The unit pair always belongs to the physical source. */
export interface SignalMeta {
  address?: string;
  comment?: string;
  source?: string;
  unit?: string;
  unitDef?: UnitDef;
  originDataType?: string;
  Generated?: true;
}

export interface ModelMeta extends Pick<SignalMeta, 'comment' | 'originDataType' | 'Generated'> {
  symbol?: string;
  nodeName?: string;
  unit?: string;
  format?: string;
}

export interface SourceMeta extends Pick<SignalMeta, 'source' | 'unit' | 'unitDef'> {
  description?: string;
  causality?: string;
  valueReference?: number;
}

export interface PlcMeta extends SignalSourceRef {
  readonly signalSourceKey: string;
  readonly address?: string;
  readonly comment?: string;
  readonly source: string;
  readonly enabled: boolean;
}

export interface PlcIndex {
  selected(name: string): PlcMeta | undefined;
  candidates(name: string): readonly PlcMeta[];
}

const text = (value?: string) => value?.trim() ? value : undefined;
const commentOf = (model?: ModelMeta, plc?: PlcMeta) => text(model?.comment) ?? text(plc?.comment);

export function labelOf(symbol: string, nodeName?: string, model?: ModelMeta, plc?: PlcMeta, fmu?: SourceMeta): string {
  return commentOf(model, plc) ?? text(fmu?.description) ?? text(nodeName) ?? text(model?.nodeName) ?? symbol;
}

/** Display text and provenance for read-only consumers. Never use the label as a binding key. */
export function signalCaption(store: Pick<SignalStore, 'labelOf' | 'unitOf' | 'modelMeta' | 'plcMeta'>, name: string) {
  return {
    label: store.labelOf(name),
    unit: store.unitOf(name),
    modelComment: text(store.modelMeta(name)?.comment),
    plcComment: text(store.plcMeta(name)?.comment),
  };
}

export function unitOf(model?: ModelMeta, fmu?: SourceMeta): string | undefined {
  return text(model?.unit) ?? text(fmu?.unit);
}

/** Keep absence observable to MCP, force admission and callers using property presence. */
export function signalMetaView(model?: ModelMeta, plc?: PlcMeta, fmu?: SourceMeta): SignalMeta | undefined {
  const comment = commentOf(model, plc);
  const source = plc?.source ?? fmu?.source;
  const meta: SignalMeta = {};
  if (plc?.address) meta.address = plc.address;
  if (comment !== undefined) meta.comment = comment;
  if (source !== undefined) meta.source = source;
  if (fmu?.unit !== undefined) meta.unit = fmu.unit;
  if (fmu?.unitDef !== undefined) meta.unitDef = fmu.unitDef;
  if (model?.originDataType !== undefined) meta.originDataType = model.originDataType;
  if (model?.Generated) meta.Generated = true;
  return Object.keys(meta).length ? meta : undefined;
}

export type LocalMeta = Omit<SignalMeta, 'address'>;
export interface OwnedMeta { model?: ModelMeta; fmu?: SourceMeta }

/** Legacy local producers supply partial updates. PLC fields have no write path here. */
export function mergeLocalMeta(current: OwnedMeta | undefined, patch: LocalMeta): OwnedMeta {
  const result = { ...current };
  for (const key of ['comment', 'originDataType', 'Generated'] as const) {
    if (patch[key] !== undefined) result.model = { ...result.model, [key]: patch[key] };
  }
  for (const key of ['source', 'unit', 'unitDef'] as const) {
    if (patch[key] !== undefined) result.fmu = { ...result.fmu, [key]: patch[key] };
  }
  return result;
}

export function clearLocalField(current: OwnedMeta, key: keyof LocalMeta): void {
  if (key === 'source' || key === 'unit' || key === 'unitDef') {
    if (current.fmu) delete current.fmu[key];
    if (current.fmu && !Object.keys(current.fmu).length) delete current.fmu;
  } else {
    if (current.model) delete current.model[key];
    if (current.model && !Object.keys(current.model).length) delete current.model;
  }
}
