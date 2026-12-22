// SPDX-License-Identifier: AGPL-3.0-only
export function requestPublishProbe(baseUrl: string, rel: string, options?: {
  fetchImpl?: typeof fetch; timeoutMs?: number; method?: string;
}): Promise<Response | { error: string }>;
export function retryPublishProbe<T extends { findings: string[] }>(probe: () => Promise<T>, options?: {
  sleep?: (ms: number) => Promise<void>; attempts?: number;
}): Promise<T>;
