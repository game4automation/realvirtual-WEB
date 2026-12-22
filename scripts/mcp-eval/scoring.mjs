// Pure scoring logic of the MCP tool-choice eval (plan-2471). No I/O.
//
// expect entry:  { tool: string, match?: { <argName>: scalar | scalar[] }, matchArgs?: { ... } }
//   match      Required argument values on the call's top-level arguments. Scalars compare by String() equality,
//              an array value means "any of these". Extra arguments in the call are fine.
//   matchArgs  Same, applied to JSON.parse(arguments.args) (web_query / web_execute pass their args as a JSON string).
// A call is a HIT if it satisfies ANY entry of the expectation list.

/** Tools that do not count as the "first action": a call to them before acting is recorded as helpFirst. */
export const HELP_TOOLS = new Set(['web_help']);

const eqScalar = (a, b) => (a === b) || (a !== null && b !== null && typeof a !== 'object' && typeof b !== 'object' && String(a) === String(b));

function valueMatches(actual, wanted) {
  if (Array.isArray(wanted)) return wanted.some((w) => eqScalar(actual, w));
  return eqScalar(actual, wanted);
}

function subsetMatches(obj, match) {
  if (!match) return true;
  if (!obj || typeof obj !== 'object') return false;
  return Object.entries(match).every(([k, w]) => k in obj && valueMatches(obj[k], w));
}

export function parseJsonArg(v) {
  if (v && typeof v === 'object') return v;
  if (typeof v !== 'string') return null;
  try { const p = JSON.parse(v); return p && typeof p === 'object' ? p : null; } catch { return null; }
}

export function callMatches(call, expectList) {
  if (!call) return false;
  return (expectList ?? []).some((e) => {
    if (e.tool !== call.tool) return false;
    if (!subsetMatches(call.arguments ?? {}, e.match)) return false;
    if (e.matchArgs && !subsetMatches(parseJsonArg(call.arguments?.args), e.matchArgs)) return false;
    return true;
  });
}

/** The first call that is not a help call, or null. */
export function firstActionCall(calls) {
  return (calls ?? []).find((c) => !HELP_TOOLS.has(c.tool)) ?? null;
}

/** True when the very first call of the run is a help call. */
export function isHelpFirst(calls) {
  return !!calls?.length && HELP_TOOLS.has(calls[0].tool);
}

// ---- schema validation (small JSON-Schema subset: type, required, enum, properties, items) ----
function typeOk(v, t) {
  switch (t) {
    case 'string': return typeof v === 'string';
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'integer': return Number.isInteger(v);
    case 'boolean': return typeof v === 'boolean';
    case 'array': return Array.isArray(v);
    case 'object': return v !== null && typeof v === 'object' && !Array.isArray(v);
    case 'null': return v === null;
    default: return true;
  }
}

export function validateValue(v, schema, path = '$') {
  const errs = [];
  if (!schema || typeof schema !== 'object') return errs;
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeOk(v, t))) { errs.push(`${path}: expected ${types.join('|')}`); return errs; }
  }
  if (schema.enum && !schema.enum.some((e) => e === v)) errs.push(`${path}: not in enum`);
  if (schema.type === 'object' || (schema.properties && typeOk(v, 'object'))) {
    for (const r of schema.required ?? []) if (!(r in v)) errs.push(`${path}.${r}: required`);
    for (const [k, sub] of Object.entries(schema.properties ?? {})) if (k in v) errs.push(...validateValue(v[k], sub, `${path}.${k}`));
    if (schema.additionalProperties === false) for (const k of Object.keys(v)) if (!(k in (schema.properties ?? {}))) errs.push(`${path}.${k}: unknown property`);
  }
  if (Array.isArray(v) && schema.items) v.forEach((x, i) => errs.push(...validateValue(x, schema.items, `${path}[${i}]`)));
  return errs;
}

/** Validates the call's arguments against the tool's inputSchema from the snapshot. Unknown tool = invalid. */
export function validateCall(call, tools) {
  if (!call) return { valid: false, errors: ['no call'] };
  const tool = tools.find((t) => t.name === call.tool);
  if (!tool) return { valid: false, errors: [`unknown tool ${call.tool}`] };
  const errors = validateValue(call.arguments ?? {}, { type: 'object', ...(tool.inputSchema ?? {}) });
  return { valid: errors.length === 0, errors };
}

/** Scores one run. calls = [{tool, arguments}] in order, as logged by the mock server. */
export function scoreRun({ calls, expect, tools }) {
  const first = firstActionCall(calls);
  const hit = callMatches(first, expect);
  return {
    callCount: calls?.length ?? 0,
    helpFirst: isHelpFirst(calls),
    firstTool: first?.tool ?? null,
    hit,
    anyHit: (calls ?? []).some((c) => callMatches(c, expect)),
    schemaValid: first ? validateCall(first, tools).valid : false,
    schemaErrors: first ? validateCall(first, tools).errors : ['no call'],
    noCall: !first,
  };
}

/** Aggregates scored results (each with {model, taskId, hit, ...}) into per-model and per-task rates. */
export function aggregate(rows) {
  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
  const sd = (a) => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };
  const models = [...new Set(rows.map((r) => r.model))];
  const perModel = {};
  for (const m of models) {
    const rs = rows.filter((r) => r.model === m && !r.error);
    const runs = [...new Set(rs.map((r) => r.run))].sort();
    const perRunHit = runs.map((k) => mean(rs.filter((r) => r.run === k).map((r) => (r.hit ? 1 : 0))));
    perModel[m] = {
      n: rs.length, errors: rows.filter((r) => r.model === m && r.error).length,
      hitRate: mean(rs.map((r) => (r.hit ? 1 : 0))), hitRateSd: sd(perRunHit), perRunHit,
      anyHitRate: mean(rs.map((r) => (r.anyHit ? 1 : 0))),
      schemaValidRate: mean(rs.map((r) => (r.schemaValid ? 1 : 0))),
      helpFirstRate: mean(rs.map((r) => (r.helpFirst ? 1 : 0))),
      noCallRate: mean(rs.map((r) => (r.noCall ? 1 : 0))),
      meanCalls: mean(rs.map((r) => r.callCount)),
      meanFirstTurnInputTokens: mean(rs.filter((r) => r.firstTurnInputTokens != null).map((r) => r.firstTurnInputTokens)),
      meanCostUsd: mean(rs.filter((r) => r.costUsd != null).map((r) => r.costUsd)),
    };
  }
  const taskIds = [...new Set(rows.map((r) => r.taskId))];
  const perTask = taskIds.map((id) => {
    const o = { taskId: id };
    for (const m of models) { const rs = rows.filter((r) => r.taskId === id && r.model === m && !r.error); o[m] = rs.length ? mean(rs.map((r) => (r.hit ? 1 : 0))) : null; }
    return o;
  });
  return { perModel, perTask };
}
