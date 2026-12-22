const stages = ['development', 'beta', 'stable'];
const idPattern = /^[a-z][a-zA-Z0-9-]*\.[a-z][a-zA-Z0-9.-]*$/;
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const approved = value => ['thomas', 'vincent'].includes(value);
export function validateReleaseGates(data, predecessor) {
  const fail = message => { throw new Error(`release-gates: ${message}`); };
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!object(data) || data.version !== 1 || !Array.isArray(data.baseline) || !object(data.gates) || !Array.isArray(data.transitions)) fail('invalid schema');
  if (new Set(data.baseline).size !== data.baseline.length || data.baseline.some(id => !idPattern.test(id) || !Object.hasOwn(data.gates, id))) fail('invalid baseline');
  // A transition promotes either a code gate (`gates`) or, with kind "registration", a Private feature
  // registration of tier-manifest.json (kebab id, no gate entry); the manifest guard reads the latter.
  const registrationId = /^[a-z][a-z0-9-]*$/;
  for (const t of data.transitions) {
    const target = object(t) && (t.kind === 'registration' ? registrationId.test(t.id) : t.kind === undefined && Object.hasOwn(data.gates, t.id));
    if (!target || !stages.includes(t.from) || !stages.includes(t.to) || stages.indexOf(t.to) !== stages.indexOf(t.from) + 1 || !date(t.date) || !approved(t.approvedBy)) fail('invalid transition');
  }
  for (const [id, gate] of Object.entries(data.gates)) {
    if (!idPattern.test(id) || !object(gate) || !stages.includes(gate.stage) || (gate.since !== undefined && !date(gate.since)) || (gate.approvedBy !== undefined && !approved(gate.approvedBy)) || (gate.docs !== undefined && (!Array.isArray(gate.docs) || gate.docs.some(p => typeof p !== 'string' || !p.trim())))) fail(`invalid gate ${id}`);
    const baseline = data.baseline.includes(id);
    const transition = data.transitions.some(t => t.id === id && t.to === gate.stage && t.date === gate.since && t.approvedBy === gate.approvedBy);
    if (gate.stage !== 'development' && (!date(gate.since) || !approved(gate.approvedBy) || (!baseline && !transition))) fail(`unapproved promotion ${id}`);
    if (predecessor && !Object.hasOwn(predecessor.gates, id) && !baseline && gate.stage !== 'development' && !transition) fail(`new gate must start in development: ${id}`);
    const previous = predecessor?.gates[id];
    if (previous && previous.stage !== gate.stage && !data.transitions.some(t => t.id === id && t.from === previous.stage && t.to === gate.stage && t.date === gate.since && t.approvedBy === gate.approvedBy)) fail(`missing transition ${id}`);
  }
  return data;
}
export function releasedGateIds(data, audience = 'customer') {
  validateReleaseGates(data);
  return Object.entries(data.gates).filter(([, gate]) => gate.stage !== 'development' || audience === 'beta' || audience === 'dev').map(([id]) => id);
}
