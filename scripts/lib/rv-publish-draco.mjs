// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Node-only publish helpers (plan-2469). Call on staging copies, in this order:
 * compressStagedGlbs -> sign -> stampProjectDocumentRows -> encrypt -> catalog stamp.
 * Compression never updates manifests; project rows always describe signed plaintext.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { compressGlbBytes, getIO, hasDraco, isSigned, PUBLISH_DRACO_OPTIONS, readGlbJson } from '../compress-glb.mjs';
import { sha256Buffer } from './rv-hash.mjs';
import { updateDocumentRow } from './rv-project-json.mjs';

export { PUBLISH_DRACO_OPTIONS };
export const PUBLISH_DRACO_THRESHOLD_BYTES = 5 * 1024 * 1024;
// Until the plan-2469 Phase 4 acceptance (Thomas's visual check), no channel compresses by default; after acceptance set demo and hosted to true — this is the one switch.
export const PUBLISH_DRACO_CHANNEL_DEFAULT = Object.freeze({ demo: false, hosted: false, delivery: false });
const CACHE_VERSION = 1; // Includes the tolerance policy; bump if the verifier/profile changes.

/** One run override, shared by every publishing/delivery CLI. */
export function parseDracoArguments(argv) {
  const on = argv.includes('--draco');
  const off = argv.includes('--no-draco');
  if (on && off) throw new Error('--draco and --no-draco cannot be combined.');
  return on ? true : off ? false : undefined;
}

export function reportPublishDraco(reports, log = console.log) {
  if (!reports.length) return;
  log('GLB | raw bytes | draco bytes | decision | source | reason');
  for (const row of reports) {
    log(`${row.path} | ${row.rawBytes} | ${row.dracoBytes ?? '—'} | ${row.decision} | ${row.source} | ${row.reason ?? '—'}`);
  }
}

function resolveThresholdBytes(thresholdBytes = PUBLISH_DRACO_THRESHOLD_BYTES) {
  if (!Number.isFinite(thresholdBytes) || thresholdBytes < 0) throw new Error('thresholdBytes must be a non-negative finite number');
  return thresholdBytes;
}

function resolveChannelDefault(channelDefault = PUBLISH_DRACO_CHANNEL_DEFAULT) {
  if (!channelDefault || typeof channelDefault !== 'object' || Array.isArray(channelDefault)
    || Object.keys(channelDefault).length !== 3
    || !['demo', 'hosted', 'delivery'].every(channel => Object.hasOwn(channelDefault, channel) && typeof channelDefault[channel] === 'boolean')) {
    throw new Error('channelDefault must contain exactly demo, hosted and delivery boolean values');
  }
  return channelDefault;
}

/** Pure resolution. Invalid stored values behave as auto and carry a warning. */
export function resolveCompress({ doc, channel, cli, customer, project, sizeBytes, thresholdBytes, channelDefault }) {
  if (!['demo', 'hosted', 'delivery'].includes(channel)) throw new Error(`Unknown publish channel: ${channel}`);
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) throw new Error('sizeBytes must be a non-negative finite number');
  const threshold = resolveThresholdBytes(thresholdBytes);
  const defaults = resolveChannelDefault(channelDefault);
  const warnings = [];
  const setting = (value, label, allowed) => {
    if (value === undefined || allowed.includes(value)) return value;
    warnings.push(`Invalid ${label}: ${JSON.stringify(value)}; using auto`);
    return 'auto';
  };
  const documentValue = setting(doc?.compress, 'document compress', [false, true]);
  const cliValue = setting(cli, 'CLI compress', [true, false, 'on', 'off', 'auto']);
  const customerValue = channel === 'delivery'
    ? setting(customer?.delivery?.compress, 'delivery.compress', ['on', 'off']) : undefined;
  const projectValue = setting(project?.settings?.compress, 'settings.compress', ['auto', 'on', 'off']);
  let enabled = defaults[channel];
  let source = 'channel-default';
  if (documentValue === false) { enabled = false; source = 'document'; }
  else if (cliValue !== undefined && cliValue !== 'auto') { enabled = cliValue === true || cliValue === 'on'; source = 'cli'; }
  else if (customerValue === 'on' || customerValue === 'off') { enabled = customerValue === 'on'; source = 'customer'; }
  else if (projectValue === 'on' || projectValue === 'off') { enabled = projectValue === 'on'; source = 'project'; }
  const result = !enabled ? { decision: 'raw', source, reason: source === 'channel-default' ? 'channel-default-off' : 'opt-out' }
    : sizeBytes < threshold ? { decision: 'raw', source, reason: 'below-threshold' }
      : { decision: 'draco', source };
  return warnings.length ? { ...result, warnings } : result;
}

/** Find numeric bufferView references anywhere below any extras object, not images. */
export function hasEmbeddedBufferViewResources(json) {
  const visit = (value, inExtras = false) => {
    if (!value || typeof value !== 'object') return false;
    if (inExtras && typeof value.bufferView === 'number') return true;
    return Object.entries(value).some(([key, child]) => visit(child, inExtras || key === 'extras'));
  };
  return visit(json);
}

function metadata(json) {
  const { nodes, scenes, scene, materials, textures, samplers, cameras, extras } = json;
  return {
    nodes, scenes, scene, materials, textures, samplers, cameras, extras,
    meshes: (json.meshes ?? []).map(({ primitives, ...mesh }) => ({
      ...mesh,
      primitives: primitives.map(({ attributes, indices: _indices, extensions, targets, ...primitive }) => ({
        ...primitive,
        semantics: Object.keys(attributes).sort(),
        targets: targets?.map(target => Object.keys(target).sort()),
        extensions: Object.fromEntries(Object.entries(extensions ?? {}).filter(([key]) => key !== 'KHR_draco_mesh_compression')),
      })),
    })),
  };
}

/** Count exact zero-area triangles, including collinear triangles with distinct indices.
 * Only vertices used by surviving triangles participate in the symmetric comparison:
 * Draco may legitimately drop vertices belonging exclusively to removed degenerates.
 */
function topology(primitive) {
  const position = primitive.getAttribute('POSITION');
  const indices = primitive.getIndices();
  const count = indices?.getCount() ?? position.getCount();
  const index = i => indices ? indices.getScalar(i) : i;
  const mode = primitive.getMode();
  const vertices = new Set();
  let nondegenerate = 0;
  let degenerate = 0;
  const triangle = (a, b, c) => {
    const pa = position.getElement(a, []), pb = position.getElement(b, []), pc = position.getElement(c, []);
    const u = pb.map((n, i) => n - pa[i]), v = pc.map((n, i) => n - pa[i]);
    const area = (u[1] * v[2] - u[2] * v[1]) ** 2 + (u[2] * v[0] - u[0] * v[2]) ** 2 + (u[0] * v[1] - u[1] * v[0]) ** 2;
    if (!Number.isFinite(area)) throw new Error('Non-finite triangle geometry');
    if (area === 0) { degenerate += 1; return; }
    nondegenerate += 1;
    vertices.add(a); vertices.add(b); vertices.add(c);
  };
  if (mode === 4) for (let i = 0; i + 2 < count; i += 3) triangle(index(i), index(i + 1), index(i + 2));
  else if (mode === 5) for (let i = 0; i + 2 < count; i += 1) triangle(index(i), index(i + 1), index(i + 2));
  else if (mode === 6) for (let i = 1; i + 1 < count; i += 1) triangle(index(0), index(i), index(i + 1));
  else for (let i = 0; i < count; i += 1) vertices.add(index(i));
  return { nondegenerate, degenerate, vertices: [...vertices] };
}

function normalAngle(a, b) {
  const length = Math.hypot(...a) * Math.hypot(...b);
  if (!length) return Math.hypot(...a) === Math.hypot(...b) ? 0 : 180;
  return Math.acos(Math.max(-1, Math.min(1, a.reduce((sum, v, i) => sum + v * b[i], 0) / length))) * 180 / Math.PI;
}

/** Search both ways. Candidate ranking includes attributes so coincident vertices at
 * a hard edge or UV seam are matched to the right copy rather than an arbitrary one.
 */
function compareVertices(from, to, fromVertices, toVertices, positionLimit, uvLimits, worst) {
  const pa = from.getAttribute('POSITION'), pb = to.getAttribute('POSITION');
  const na = from.getAttribute('NORMAL'), nb = to.getAttribute('NORMAL');
  const uvPairs = [...uvLimits].map(([semantic, limit]) => [from.getAttribute(semantic), to.getAttribute(semantic), limit]);
  const cell = positionLimit;
  const grid = new Map();
  const key = p => p.map(v => Math.floor(v / cell)).join(',');
  for (const i of toVertices) {
    const p = pb.getElement(i, []);
    if (!p.every(Number.isFinite)) throw new Error('Non-finite POSITION');
    const k = key(p);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(i);
  }
  let ok = true;
  for (const i of fromVertices) {
    const p = pa.getElement(i, []);
    if (!p.every(Number.isFinite)) throw new Error('Non-finite POSITION');
    const c = p.map(v => Math.floor(v / cell));
    let best = { positionMm: Infinity, normalDeg: 0, uv: 0, score: Infinity };
    for (let x = -1; x <= 1; x += 1) for (let y = -1; y <= 1; y += 1) for (let z = -1; z <= 1; z += 1) {
      for (const j of grid.get(`${c[0] + x},${c[1] + y},${c[2] + z}`) ?? []) {
        const q = pb.getElement(j, []);
        const distance = Math.hypot(...p.map((v, k) => v - q[k]));
        const angle = na && nb ? normalAngle(na.getElement(i, []), nb.getElement(j, [])) : 0;
        let uv = 0, uvScore = 0;
        for (const [a, b, limit] of uvPairs) {
          const av = a.getElement(i, []), bv = b.getElement(j, []);
          const error = Math.max(...av.map((v, k) => Math.abs(v - bv[k])));
          uv = Math.max(uv, error);
          uvScore = Math.max(uvScore, error / limit);
        }
        const score = Math.max(distance / positionLimit, angle / 2, uvScore);
        if (!Number.isFinite(score)) throw new Error('Non-finite NORMAL or TEXCOORD');
        if (score < best.score) best = { positionMm: distance * 1000, normalDeg: angle, uv, score };
      }
    }
    worst.positionMm = Math.max(worst.positionMm, best.positionMm);
    worst.normalDeg = Math.max(worst.normalDeg, best.normalDeg);
    worst.uv = Math.max(worst.uv, best.uv);
    if (best.score > 1) ok = false;
  }
  return ok;
}

/** Decode before checking geometry; no comparison relies on vertex/index order.
 * Positions are glTF metres, the report uses mm. Limits are fixed by plan-2469.
 */
export async function verifyDracoTolerance(rawBytes, dracoBytes) {
  const result = { ok: false, worst: { positionMm: 0, normalDeg: 0, uv: 0 }, degenerateRemoved: 0, findings: [] };
  try {
    const io = await getIO();
    const raw = await io.readBinary(new Uint8Array(rawBytes));
    const decoded = await io.readBinary(new Uint8Array(dracoBytes));
    // The decoder leaves a document-level Draco extension installed. Remove it
    // before serialising metadata so the writer does not encode a second time.
    for (const doc of [raw, decoded]) {
      for (const extension of doc.getRoot().listExtensionsUsed()) {
        if (extension.extensionName === 'KHR_draco_mesh_compression') extension.dispose();
      }
    }
    // Normalise JSON defaults through the same writer on both sides. Storage
    // indices/bufferViews are excluded; names, ordered hierarchy, ids/extras,
    // transforms, material assignments and complete material values are exact.
    const a = await io.writeJSON(raw), b = await io.writeJSON(decoded);
    if (!isDeepStrictEqual(metadata(a.json), metadata(b.json))) result.findings.push('Tree, names, extras or materials changed');
    const images = doc => doc.getRoot().listTextures().map(t => sha256Buffer(t.getImage() ?? new Uint8Array()));
    if (!isDeepStrictEqual(images(raw), images(decoded))) result.findings.push('Texture payload changed');
    const am = raw.getRoot().listMeshes(), bm = decoded.getRoot().listMeshes();
    if (am.length !== bm.length) result.findings.push('Mesh count changed');
    for (let m = 0; m < Math.min(am.length, bm.length); m += 1) {
      const ap = am[m].listPrimitives(), bp = bm[m].listPrimitives();
      if (ap.length !== bp.length) result.findings.push(`Mesh ${m}: primitive count changed`);
      for (let p = 0; p < Math.min(ap.length, bp.length); p += 1) {
        const label = `Mesh ${m}, primitive ${p}`;
        const pa = ap[p].getAttribute('POSITION'), pb = bp[p].getAttribute('POSITION');
        if (!pa || !pb) { result.findings.push(`${label}: missing POSITION`); continue; }
        if (!isDeepStrictEqual(ap[p].listSemantics().sort(), bp[p].listSemantics().sort())) {
          result.findings.push(`${label}: attribute semantics changed`); continue;
        }
        const ta = topology(ap[p]), tb = topology(bp[p]);
        result.degenerateRemoved += Math.max(0, ta.degenerate - tb.degenerate);
        if (ta.nondegenerate !== tb.nondegenerate || tb.degenerate > ta.degenerate) result.findings.push(`${label}: non-degenerate triangle count changed`);
        const min = pa.getMinNormalized([]), max = pa.getMaxNormalized([]);
        const extent = Math.max(...max.map((v, i) => v - min[i]));
        const positionLimit = Math.max(0.00005, extent / 16384);
        const uvLimits = new Map();
        for (const semantic of ap[p].listSemantics().filter(s => s.startsWith('TEXCOORD_'))) {
          const uv = ap[p].getAttribute(semantic), lo = uv.getMinNormalized([]), hi = uv.getMaxNormalized([]);
          // A constant UV has a zero quantisation range; allow only float noise.
          uvLimits.set(semantic, Math.max(1e-12, Math.max(...hi.map((v, i) => v - lo[i])) / 8192));
        }
        const forward = compareVertices(ap[p], bp[p], ta.vertices, tb.vertices, positionLimit, uvLimits, result.worst);
        const backward = compareVertices(bp[p], ap[p], tb.vertices, ta.vertices, positionLimit, uvLimits, result.worst);
        if (!forward || !backward) result.findings.push(`${label}: position, normal or UV tolerance exceeded`);
      }
    }
    result.ok = result.findings.length === 0;
  } catch (error) {
    result.findings.push(`Cannot verify Draco output: ${error.message}`);
  }
  return result;
}

function assertInside(root, target) {
  const rel = relative(root, target);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) throw new Error(`Path leaves staging: ${target}`);
}

/** Only manifest-owned GLBs are documents. Legacy/incomplete rows warn and skip
 * (plan-2469); unsafe filesystem references still abort before any writes.
 */
function stagedDocuments(stagingDir, warn = message => console.warn(message)) {
  const root = resolve(stagingDir);
  if (lstatSync(root).isSymbolicLink()) throw new Error(`Staging root is a symlink: ${root}`);
  const realRoot = realpathSync(root);
  const documents = [];
  const visit = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      if (entry.isSymbolicLink()) throw new Error(`Symlink in staging: ${join(dir, entry.name)}`);
      if (['.git', 'node_modules', '.contracts'].includes(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { visit(path); continue; }
      if (entry.name !== 'project.json') continue;
      if (lstatSync(path).nlink > 1) throw new Error(`Hard-linked staging manifest: ${path}`);
      const project = JSON.parse(readFileSync(path, 'utf8'));
      const skip = (reason, row) => warn(`${path}${row === undefined ? '' : ` documents[${row}]`}: skipping (${reason})`);
      if (!Array.isArray(project?.documents)) { skip('no-documents'); continue; }
      const ids = new Set();
      for (const [row, doc] of project.documents.entries()) {
        if (typeof doc?.id !== 'string' || !doc.id) { skip('not-a-glb-row', row); continue; }
        if (ids.has(doc.id)) { skip('duplicate-row', row); continue; }
        // Reserve even an incomplete first row: the shared writer selects by id.
        ids.add(doc.id);
        if (typeof doc.path !== 'string' || !/\.glb$/i.test(doc.path)) { skip('not-a-glb-row', row); continue; }
        const glbPath = resolve(dir, doc.path);
        assertInside(root, glbPath);
        try {
          const glbStat = lstatSync(glbPath);
          if (glbStat.isSymbolicLink()) throw new Error(`Symlink in staging: ${glbPath}`);
          assertInside(realRoot, realpathSync(glbPath));
          if (glbStat.nlink > 1) throw new Error(`Hard-linked staging GLB: ${glbPath}`);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          skip('missing-file', row);
          continue;
        }
        documents.push({ project, doc, projectJsonPath: path, glbPath, path: relative(root, glbPath).split(sep).join('/') });
      }
    }
  };
  visit(root);
  return documents;
}

/** ctx: channel, optional cli/customer/project, channelDefault, thresholdBytes, cacheDir, dracoOptions, warn.
 * Reports SHA/size of the output of THIS step, before signing. The cache stores
 * only verified Draco bytes. Cache hits are verified too, never blindly trusted.
 */
export async function compressStagedGlbs(stagingDir, ctx) {
  const thresholdBytes = resolveThresholdBytes(ctx.thresholdBytes);
  const channelDefault = resolveChannelDefault(ctx.channelDefault);
  const options = { ...PUBLISH_DRACO_OPTIONS, ...ctx.dracoOptions };
  const settingsHash = sha256Buffer(Buffer.from(JSON.stringify({ version: CACHE_VERSION, options: Object.fromEntries(Object.entries(options).sort()) })));
  const warn = ctx.warn ?? (message => console.warn(message));
  const reports = [];
  const processed = new Map();
  const entries = stagedDocuments(stagingDir, warn).map(entry => {
    const resolution = resolveCompress({ ...ctx, thresholdBytes, channelDefault, doc: entry.doc, project: ctx.project ?? entry.project, sizeBytes: statSync(entry.glbPath).size });
    return { ...entry, resolution };
  });
  // A shared file must not silently bypass an opt-out in another manifest.
  const decisions = new Map();
  for (const entry of entries) {
    if (decisions.has(entry.glbPath) && decisions.get(entry.glbPath) !== entry.resolution.decision) {
      throw new Error(`Conflicting compression settings for staged document: ${entry.path}`);
    }
    decisions.set(entry.glbPath, entry.resolution.decision);
  }
  for (const { doc, glbPath, path, projectJsonPath, resolution } of entries) {
    for (const warning of resolution.warnings ?? []) warn(`${path}: ${warning}`);
    if (processed.has(glbPath)) {
      const previous = processed.get(glbPath);
      const report = { ...previous, path, projectJsonPath, documentId: doc.id, source: resolution.source };
      if (previous.reason === 'opt-out' || previous.reason === 'channel-default-off' || previous.reason === 'below-threshold') report.reason = resolution.reason;
      if (resolution.warnings) report.warnings = resolution.warnings;
      else delete report.warnings;
      reports.push(report);
      continue;
    }
    const raw = readFileSync(glbPath);
    const rawSha256 = sha256Buffer(raw);
    const report = { path, projectJsonPath, documentId: doc.id, ...resolution, rawBytes: raw.length, dracoBytes: null,
      rawSha256, sha256: rawSha256, settingsHash, cacheHit: false };
    // Raw delivery/opt-out and below-threshold paths never need to parse or decode geometry.
    if (report.decision === 'draco' && hasDraco(raw)) { report.decision = 'raw'; report.reason = 'already-draco'; }
    else if (report.decision === 'draco' && hasEmbeddedBufferViewResources(readGlbJson(raw))) { report.decision = 'raw'; report.reason = 'embedded-resources'; }
    if (report.decision === 'draco') {
      if (isSigned(raw)) throw new Error(`refusing to compress a signed GLB: ${path}; compress first, sign afterwards`);
      const cachePath = ctx.cacheDir ? join(ctx.cacheDir, `${report.rawSha256}-${settingsHash}.glb`) : null;
      let bytes, tolerance;
      if (cachePath && existsSync(cachePath)) {
        bytes = readFileSync(cachePath);
        try {
          tolerance = hasDraco(bytes) && !isSigned(bytes) ? await verifyDracoTolerance(raw, bytes) : null;
        } catch { tolerance = null; }
        if (tolerance?.ok) report.cacheHit = true;
        else { warn(`${path}: invalid Draco cache entry; recompressing`); bytes = undefined; }
      }
      if (!bytes) {
        bytes = (await compressGlbBytes(raw, { dracoOptions: options, label: path })).bytes;
        tolerance = await verifyDracoTolerance(raw, bytes);
      }
      report.tolerance = tolerance;
      if (!tolerance.ok) {
        report.decision = 'raw'; report.reason = 'tolerance';
        warn(`${path}: Draco tolerance failed; keeping raw GLB: ${tolerance.findings.join('; ')}`);
      } else {
        if (cachePath && !report.cacheHit) { mkdirSync(dirname(cachePath), { recursive: true }); writeFileSync(cachePath, bytes); }
        writeFileSync(glbPath, bytes);
        report.dracoBytes = bytes.length;
        report.sha256 = sha256Buffer(bytes);
      }
    }
    processed.set(glbPath, report);
    reports.push(report);
  }
  return reports;
}

/** Invoke AFTER signing and BEFORE encryption, including library projects.
 * Uses the shared writer to retain field order, unknown fields and final newline.
 */
export function stampProjectDocumentRows(stagingDir) {
  return stagedDocuments(stagingDir).map(({ projectJsonPath, doc, glbPath, path }) => {
    if (lstatSync(projectJsonPath).nlink > 1) throw new Error(`Hard-linked staging manifest: ${projectJsonPath}`);
    const row = updateDocumentRow(projectJsonPath, { id: doc.id }, { glbPath, mtimeRounding: 'floor' });
    return { path, documentId: doc.id, sha256: row.sha256, sizeBytes: row.sizeBytes };
  });
}
