// SPDX-License-Identifier: AGPL-3.0-only
export interface ManifestClient { getFileIfExists(path: string): Promise<string | Buffer | null> }
export function manifestHashDiff(client: ManifestClient, localDir: string, remotePrefix: string,
  report?: (rel: string) => void): Promise<Set<string>>;
export function manifestDocumentRels(distDir: string): string[];
export function verifyPublishedDocuments(options: {
  distDir: string; baseUrl: string; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number; now?: () => number;
}): Promise<string[]>;
export function reportHashPreview(client: ManifestClient, filtered: { coreRoot?: string; distDir: string }, remotePrefix: string, options?: {
  projects?: Array<{ srcDir: string; code: string }>; projectDir?: string | null; report?: (line: string) => void;
}): Promise<void>;
