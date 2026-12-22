import { existsSync, readFileSync } from 'node:fs';
import { validateReleaseGates, releasedGateIds } from './lib/rv-release-gates.mjs';
export { validateReleaseGates, releasedGateIds };
export function readReleasedGates(audience, path = new URL('../release-gates.json', import.meta.url)) {
  return releasedGateIds(JSON.parse(readFileSync(path, 'utf8')), audience);
}

export function readGateIds(path = new URL('../release-gates.json', import.meta.url)) { return Object.keys(validateReleaseGates(JSON.parse(readFileSync(path, 'utf8'))).gates); }

// Private registration names are build metadata only for internal audiences.
export function readStages(audience, gatePath = new URL('../release-gates.json', import.meta.url), manifestPath = new URL('../../realvirtual-WebViewer-Private~/tier-manifest.json', import.meta.url)) {
  const internal = audience === 'dev' || audience === 'beta';
  const gates = validateReleaseGates(JSON.parse(readFileSync(gatePath, 'utf8'))).gates;
  const stages = Object.fromEntries(Object.entries(gates)
    .filter(([, gate]) => internal || gate.stage === 'beta')
    .map(([id, gate]) => [id, gate.stage]));
  if (internal && manifestPath && existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    for (const [id, registration] of Object.entries(manifest.registrations ?? {})) {
      if (registration.status === 'development' || registration.status === 'beta') stages[id] = registration.status;
    }
  }
  return stages;
}
