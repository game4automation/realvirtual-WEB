// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export const RV_EMBED_PULL_ZONE_ID: '5668163';
export const RV_EMBED_REMOTE_ROOT: 'embed';
export const RV_EMBED_PUBLIC_ORIGIN: 'https://realvirtual.io';
export const RV_EMBED_PURGE_ENDPOINT: 'https://api.bunny.net/purge';
export const PUBLIC_VERIFY_BACKOFF_MS: number[];
export interface EmbedArtifact { rel: string; bytes: Buffer; size: number; hash: string }
export interface EmbedDelivery {
  purgeUrl(publicUrl: string): Promise<void>;
  getPublicFile(publicUrl: string): Promise<Buffer>;
}
export class EmbedDeliveryClient implements EmbedDelivery {
  constructor(options: { apiKey: string; fetchImpl?: typeof fetch });
  apiKey: string;
  fetchImpl: typeof fetch;
  purgeUrl(publicUrl: string): Promise<void>;
  getPublicFile(publicUrl: string): Promise<Buffer>;
}
export function majorMinorVersion(version: string): string;
export function embedPrefixes(version: string, options?: { pro?: boolean }): { version: string; latest?: string };
export function sha256(bytes: string | NodeJS.ArrayBufferView): string;
export function isContentHashedArtifact(relativePath: string): boolean;
export function assertEmbedRemotePath(remotePath: string, allowedPrefix?: string): string;
export function assertEmbedPublicUrl(publicUrl: string): string;
export function embedPublicUrl(remotePath: string): string;
export function collectEmbedArtifacts(distDir?: string, options?: { pro?: boolean }): EmbedArtifact[];
export function loadEmbedDeployConfig(env?: Record<string, string | undefined>, options?: { dryRun?: boolean }): {
  version: string; region: string; zone: string; storageKey: string; apiKey: string; pullZoneId: string;
};
export function verifyPublicArtifact(options: {
  deliveryClient: Pick<EmbedDelivery, 'getPublicFile'>; artifact: Pick<EmbedArtifact, 'hash'>; publicUrl: string;
  backoffMs?: number[]; sleep?: (milliseconds: number) => Promise<void>; log?: (line: string) => void;
}): Promise<string>;
export function deployEmbedArtifacts(options: {
  client: { putFile(bytes: Buffer, remotePath: string, contentType: string): Promise<unknown>; getFile(remotePath: string): Promise<Buffer> } | null;
  deliveryClient: EmbedDelivery | null; artifacts: EmbedArtifact[]; version: string; dryRun?: boolean; pro?: boolean; distDir?: string;
  publicVerifyBackoffMs?: number[]; sleep?: (milliseconds: number) => Promise<void>; log?: (line: string) => void;
}): Promise<{
  prefixes: { version: string; latest?: string };
  results: Array<{ alias: string; remotePath: string; hash: string; verified: boolean; publicVerified?: boolean }>;
  mutableArtifacts: EmbedArtifact[];
}>;
export function loadDotEnv(root?: string, env?: Record<string, string | undefined>): Record<string, string | undefined>;
export function main(): Promise<void>;
