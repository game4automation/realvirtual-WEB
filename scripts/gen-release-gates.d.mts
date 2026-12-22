export function validateReleaseGates(data: any, predecessor?: any): any;
export function releasedGateIds(data: any, audience?: string): string[];
export function readReleasedGates(audience: string, path?: string | URL): string[];
export function readGateIds(path?: string | URL): string[];

export function readStages(audience: string, gatePath?: string | URL, manifestPath?: string | URL | null): Record<string, 'development' | 'beta' | 'stable'>;
