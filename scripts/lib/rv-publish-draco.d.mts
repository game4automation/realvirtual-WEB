// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { DracoOptions } from '../compress-glb.mjs';
import type { DocumentRow, ProjectManifest } from './rv-project-json.mjs';

export { PUBLISH_DRACO_OPTIONS } from '../compress-glb.mjs';
export declare const PUBLISH_DRACO_THRESHOLD_BYTES: number;
export type PublishChannel = 'demo' | 'hosted' | 'delivery';
export type PublishDracoChannelDefault = Readonly<Record<PublishChannel, boolean>>;
export declare const PUBLISH_DRACO_CHANNEL_DEFAULT: PublishDracoChannelDefault;
export type CompressSource = 'document' | 'cli' | 'customer' | 'project' | 'channel-default';
export type CompressReason = 'opt-out' | 'channel-default-off' | 'below-threshold' | 'already-draco' | 'embedded-resources' | 'tolerance';

export interface CompressResolutionInput {
  doc?: DocumentRow;
  channel: PublishChannel;
  /** Boolean corresponds to --draco / --no-draco; omitted or auto uses stored settings. */
  cli?: boolean | 'on' | 'off' | 'auto';
  customer?: { delivery?: { compress?: unknown } };
  project?: ProjectManifest;
  sizeBytes: number;
  /** Non-negative finite byte threshold; defaults to PUBLISH_DRACO_THRESHOLD_BYTES (5 MiB). */
  thresholdBytes?: number;
  /** Test seam overriding the complete channel map; defaults to PUBLISH_DRACO_CHANNEL_DEFAULT. */
  channelDefault?: PublishDracoChannelDefault;
}
export interface CompressResolution {
  decision: 'draco' | 'raw';
  source: CompressSource;
  reason?: CompressReason;
  warnings?: string[];
}
export interface DracoToleranceResult {
  ok: boolean;
  worst: { positionMm: number; normalDeg: number; uv: number };
  degenerateRemoved: number;
  findings: string[];
}
export interface PublishDracoContext extends Omit<CompressResolutionInput, 'doc' | 'sizeBytes'> {
  cacheDir?: string;
  /** Defaults to the fixed publish profile. Overrides are also subject to tolerance checks. */
  dracoOptions?: DracoOptions;
  warn?: (message: string) => void;
}
export interface PublishDracoReport extends CompressResolution {
  path: string;
  projectJsonPath: string;
  documentId: string;
  rawBytes: number;
  dracoBytes: number | null;
  rawSha256: string;
  /** Output hash at the compression step, before signing. */
  sha256: string;
  settingsHash: string;
  cacheHit: boolean;
  tolerance?: DracoToleranceResult;
}
export interface StampedDocumentRow {
  path: string;
  documentId: string;
  sha256: string;
  sizeBytes: number;
}

export declare function resolveCompress(input: CompressResolutionInput): CompressResolution;
export declare function parseDracoArguments(argv: string[]): boolean | undefined;
export declare function reportPublishDraco(reports: PublishDracoReport[], log?: (line: string) => void): void;
export declare function hasEmbeddedBufferViewResources(json: unknown): boolean;
export declare function verifyDracoTolerance(rawBytes: Uint8Array | ArrayBuffer, dracoBytes: Uint8Array | ArrayBuffer): Promise<DracoToleranceResult>;
export declare function compressStagedGlbs(stagingDir: string, ctx: PublishDracoContext): Promise<PublishDracoReport[]>;
export declare function stampProjectDocumentRows(stagingDir: string): StampedDocumentRow[];
