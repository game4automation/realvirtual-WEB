export type Audience = 'customer' | 'community' | 'demo' | 'beta' | 'dev';
export const AUDIENCES: readonly Audience[];
export function normalizeAudience(value: unknown): Audience;
export function resolveAudience(options?: { env?: Record<string, string | undefined>; command?: string; fixed?: string; isCanonicalCheckout?: boolean }): Audience;
