// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Measurement, transport and deterministic reports for plan-2641. No work runs on import. */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, realpathSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { loadEagerWalker } from './eager-git-tree.mjs';
import { PIN_METRIC } from './eager-metric.mjs';

export class MeasureError extends Error {
  constructor(message) { super(message); this.name = 'MeasureError'; this.code = 2; }
}

const norm = value => String(value).replace(/\\/g, '/');
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const byId = (a, b) => compare(a.id, b.id);
const edgeKey = edge => `${edge.from}\0${edge.to}`;
const gzipBytes = text => gzipSync(text, { level: 9 }).length;
const sum = (rows, key) => rows.reduce((total, row) => total + (row[key] ?? 0), 0);
const check = (id, ok, message) => ({ id, ok, message });

export function assertChecks(checks) {
  const failed = checks.filter(item => !item.ok);
  if (failed.length) throw new MeasureError(failed.map(item => `${item.id}: ${item.message}`).join('; '));
}

/** Stable identities for checkout, staged, npm and virtual source-map paths. */
export function moduleId(absPath, { webRoot, privateRoot } = {}) {
  if (absPath == null) return '(unmapped)';
  const path = norm(absPath);
  if (path.includes('\0') || /^(?:virtual:|<|\[)/.test(path)) return `other:${path}`;
  const npm = path.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)/);
  if (npm) return `npm:${npm[1]}`;
  for (const [root, prefix] of [[privateRoot, 'private/'], [webRoot, '']]) {
    if (!root) continue;
    const base = norm(resolve(root)).replace(/\/$/, '');
    // Windows paths are case-insensitive; preserve the module's own spelling.
    const insensitive = /^[A-Za-z]:\//.test(base);
    const target = insensitive ? path.toLowerCase() : path;
    const parent = insensitive ? base.toLowerCase() : base;
    if (target.startsWith(`${parent}/`)) return prefix + path.slice(base.length + 1);
  }
  const staged = path.match(/(?:^|\/)(realvirtual-web-pro|realvirtual-web)\/(.*)$/);
  if (staged) return (staged[1] === 'realvirtual-web-pro' ? 'private/' : '') + staged[2];
  const nodeModules = path.lastIndexOf('/node_modules/');
  return `other:${nodeModules >= 0 ? path.slice(nodeModules + 1) : path.split('/').slice(-2).join('/')}`;
}

/** Same data-URL loader as measure-socket-eager; dependencies resolve from this repo. */
export async function loadStaticImportGraphHelper(root) {
  return loadEagerWalker({ root });
}

function excludedKind(spec) {
  if (/\.json(?:\?|$)/i.test(spec)) return 'json';
  if (/\.(?:css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|wasm|woff2?|ttf|mp[34]|glb|gltf|bin)(?:\?|$)/i.test(spec)
    || /[?&](?:url|raw)(?:[=&]|$)/.test(spec)) return 'asset';
  if (!spec.startsWith('.') && !spec.startsWith('/') && !spec.startsWith('@rv/')
    && !spec.startsWith('@rv-private/') && !spec.startsWith('@rv-ext')) return 'package';
  return 'other';
}

export function buildSourceModel(entryAbs, helper, roots, { metric = PIN_METRIC } = {}) {
  const files = [...helper.eagerGraph(entryAbs, { metric })];
  const modules = files.map(file => {
    const text = helper.codeText(file);
    const imports = new Set();
    const notInPin = [];
    for (const edge of helper.eagerEdges(file, { metric })) {
      if (edge.target) imports.add(moduleId(edge.target, roots));
      else notInPin.push({ spec: edge.spec, kind: edge.kind === 'static' ? excludedKind(edge.spec) : edge.kind });
    }
    // AST glob inventory and graph adjacency now share the helper's edge resolution;
    // pin remains lexical, while full includes literal eager globs and their imports.
    return {
      id: moduleId(file, roots), bytes: Buffer.byteLength(text, 'utf8'), gzip: gzipBytes(text),
      imports: [...imports].sort(),
      notInPin: [...new Map(notInPin.map(item => [`${item.kind}\0${item.spec}`, item])).values()]
        .sort((a, b) => compare(a.kind, b.kind) || compare(a.spec, b.spec)),
    };
  }).sort(byId);
  const model = { metric, entryId: moduleId(entryAbs, roots), modules, checks: [] };
  const ids = new Set(modules.map(row => row.id));
  const reached = reachable(model, model.entryId);
  const measured = sum(modules, 'bytes');
  const helperBytes = files.reduce((total, file) => total + helper.codeBytes(file), 0);
  const physicalFiles = files.map(file => {
    const path = norm(realpathSync(file));
    return process.platform === 'win32' ? path.toLowerCase() : path;
  });
  model.checks = [
    check('source-reachability', reached.size === ids.size && [...reached].every(id => ids.has(id)),
      `Metric ${metric}; reachable ids ${reached.size}; eagerGraph ids ${ids.size}`),
    check('source-bytes', measured === helperBytes, `codeText bytes ${measured}; codeBytes sum ${helperBytes}`),
    check('source-unique', ids.size === files.length && new Set(physicalFiles).size === files.length,
      `Unique ids ${ids.size}; graph files ${files.length}`),
  ];
  return model;
}

export function reachable(model, entryId = model.entryId, removedEdges = new Set()) {
  const modules = new Map(model.modules.map(row => [row.id, row]));
  const seen = new Set();
  const stack = [entryId];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const to of modules.get(id)?.imports ?? []) {
      if (!removedEdges.has(edgeKey({ from: id, to }))) stack.push(to);
    }
  }
  return seen;
}

export function exclusiveForEdges(model, entryId, edges) {
  const before = reachable(model, entryId);
  const after = reachable(model, entryId, new Set(edges.map(edgeKey)));
  const removed = model.modules.filter(row => before.has(row.id) && !after.has(row.id));
  return { removedIds: removed.map(row => row.id).sort(), bytes: sum(removed, 'bytes'), gzip: sum(removed, 'gzip') };
}

export function protectedEdges(model, protectedFiles) {
  const protectedIds = new Set(protectedFiles);
  return model.modules.filter(row => protectedIds.has(row.id))
    .flatMap(row => row.imports.map(to => ({ from: row.id, to })))
    .sort((a, b) => compare(edgeKey(a), edgeKey(b)));
}

// A single star stays inside a segment; a double star plus slash also matches zero directories.
export function matchesGlob(id, pattern) {
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      i++;
      if (pattern[i + 1] === '/') { re += '(?:.*/)?'; i++; }
      else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else re += c.replace(/[\\^$+?.()|{}\[\]]/g, '\\$&');
  }
  return new RegExp(`${re}$`).test(id);
}

/** weights: Map/object of module id -> { mainBytes, demoBytes, ... }. */
export function groupSavings(model, entryId, groups, weights = {}) {
  const actual = model.protectedEdges ?? [];
  const weightKeys = [...new Set((weights instanceof Map ? [...weights.values()] : Object.values(weights))
    .flatMap(weight => Object.keys(weight)))].sort();
  return groups.map(group => {
    const edges = actual.filter(edge => group.edges.some(pattern =>
      matchesGlob(edge.from, pattern.from) && matchesGlob(edge.to, pattern.to)));
    const saving = exclusiveForEdges(model, entryId, edges);
    const bundle = Object.fromEntries(weightKeys.map(key => [key, 0]));
    for (const id of saving.removedIds) {
      const weight = weights instanceof Map ? weights.get(id) : weights[id];
      for (const [key, value] of Object.entries(weight ?? {})) bundle[key] = (bundle[key] ?? 0) + value;
    }
    return { id: group.id, label: group.label ?? group.id, edges, ...saving, ...bundle };
  }).sort(byId);
}

/** UTF-16 mapping columns delimit UTF-8 byte spans; sourceRoot is applied by the consumer. */
export function attributeUtf8(code, map, SourceMapConsumer, mapDir, options = {}) {
  const roots = options;
  const maxUnmapped = options.maxUnmapped ?? 0.03;
  const lineStart = [0];
  for (let i = 0; i < code.length; i++) if (code[i] === '\n') lineStart.push(i + 1);
  const texts = new Map();
  let previous = { offset: 0, id: '(unmapped)' };
  let validOffsets = true;
  const add = end => {
    if (end > previous.offset) {
      const chunks = texts.get(previous.id) ?? [];
      chunks.push(code.slice(previous.offset, end));
      texts.set(previous.id, chunks);
    }
  };
  if (map) {
    const consumer = new SourceMapConsumer(map);
    try {
      consumer.eachMapping(mapping => {
        const offset = (lineStart[mapping.generatedLine - 1] ?? NaN) + mapping.generatedColumn;
        if (!Number.isInteger(offset) || offset < previous.offset || offset > code.length) {
          validOffsets = false; return;
        }
        add(offset);
        let source = mapping.source;
        if (source != null && !source.includes('\0') && !/^(?:virtual:|<|\[)/.test(source)) {
          if (source.startsWith('file:')) source = fileURLToPath(source);
          else if (!/^[a-z][a-z\d+.-]*:\/\//i.test(source)) source = resolve(mapDir, source);
        }
        previous = { offset, id: moduleId(source, roots) };
      }, null, SourceMapConsumer.GENERATED_ORDER);
    } finally { consumer.destroy?.(); }
  }
  add(code.length);
  const textById = Object.fromEntries([...texts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([id, chunks]) => [id, chunks.join('')]));
  const fileBytes = Buffer.byteLength(code, 'utf8');
  const gzip = gzipBytes(code);
  const unmappedBytes = Buffer.byteLength(textById['(unmapped)'] ?? '', 'utf8');
  const modules = Object.entries(textById).filter(([id]) => id !== '(unmapped)').map(([id, text]) => {
    const bytes = Buffer.byteLength(text, 'utf8');
    return { id, bytes, gzipAlone: gzipBytes(text), gzipShare: fileBytes ? Math.round(gzip * bytes / fileBytes) : 0 };
  });
  const mappedBytes = sum(modules, 'bytes');
  return {
    fileBytes, gzip, mappedBytes, unmappedBytes, modules, textById,
    unmappedGzipAlone: unmappedBytes ? gzipBytes(textById['(unmapped)']) : 0,
    checks: [
      check('bundle-utf8', validOffsets && mappedBytes + unmappedBytes === fileBytes
        && (options.diskBytes == null || options.diskBytes === fileBytes),
      `Mapped ${mappedBytes} + unmapped ${unmappedBytes}; UTF-8 ${fileBytes}; disk ${options.diskBytes ?? fileBytes}`),
      check('bundle-unmapped', fileBytes === 0 || unmappedBytes / fileBytes <= maxUnmapped,
        `Unmapped ${unmappedBytes}/${fileBytes} bytes; maximum ${maxUnmapped}`),
    ],
  };
}

/** Read every JS chunk once, preserving missing maps as fully unmapped chunks. */
export function attributeBuild(outDir, entryRel, SourceMapConsumer, options = {}, bootFiles = []) {
  const assets = resolve(outDir, 'assets');
  const entryFile = entryRel.replace(/^assets\//, '');
  const boot = new Set(bootFiles);
  const all = new Map();
  const bootTotals = new Map();
  const checks = [];
  let entry;
  let chunkCount = 0;
  for (const file of readdirSync(assets).filter(name => name.endsWith('.js')).sort()) {
    const path = resolve(assets, file);
    const map = existsSync(`${path}.map`) ? JSON.parse(readFileSync(`${path}.map`, 'utf8')) : null;
    const attribution = attributeUtf8(readFileSync(path, 'utf8'), map, SourceMapConsumer, assets,
      { ...options, diskBytes: statSync(path).size });
    chunkCount++;
    if (file === entryFile) entry = attribution;
    // The unmapped threshold applies only to the entry chunk.
    for (const item of attribution.checks) {
      if (item.id === 'bundle-unmapped' && file !== entryFile) continue;
      checks.push({ ...item, chunk: file });
    }
    const rows = [...attribution.modules, { id: '(unmapped)', bytes: attribution.unmappedBytes }];
    for (const row of rows) {
      all.set(row.id, (all.get(row.id) ?? 0) + row.bytes);
      if (boot.has(file)) bootTotals.set(row.id, (bootTotals.get(row.id) ?? 0) + row.bytes);
    }
  }
  if (!entry) throw new MeasureError(`Entry ${entryRel} is missing from assets`);
  const rows = values => [...values].map(([id, bytes]) => ({ id, bytes })).filter(row => row.bytes).sort(byId);
  return { entry, allChunks: rows(all), boot: rows(bootTotals), chunkCount, checks };
}

const digest = lines => createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');

export function emitRecords(part, records, write) {
  const lines = records.map(record => JSON.stringify({ part, ...record }));
  write(`@@rv-eager-begin ${JSON.stringify({ part, count: lines.length })}\n`);
  for (const line of lines) write(`@@rv-eager ${line}\n`);
  write(`@@rv-eager-end ${JSON.stringify({ part, count: lines.length, sha256: digest(lines) })}\n`);
}

/** Merge logs only if repeated, complete parts agree byte-for-byte in record content. */
export function mergeParts(...inputs) {
  const result = {};
  for (const input of inputs) for (const [part, records] of Object.entries(input)) {
    if (Object.hasOwn(result, part) && JSON.stringify(result[part]) !== JSON.stringify(records)) {
      throw new MeasureError(`Conflicting duplicate part: ${part}`);
    }
    result[part] = records;
  }
  return result;
}

export function parseLog(text) {
  let result = {};
  const pending = new Map();
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const marker = line.indexOf('@@rv-eager');
    if (marker === -1) continue;
    const prefix = line.slice(0, marker).trim();
    if (prefix && !/^\[?(?:\d{4}-\d{2}-\d{2}[T ]|\d{2}:\d{2}:\d{2})/.test(prefix)) continue;
    const match = line.slice(marker).match(/^@@rv-eager(-begin|-end)?\s+(.+)$/);
    if (!match) continue;
    let data;
    try { data = JSON.parse(match[2]); } catch { throw new MeasureError('Invalid eager record JSON'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new MeasureError('Invalid eager record object');
    const { part } = data;
    if (typeof part !== 'string' || !part) throw new MeasureError('Record without part');
    if (match[1] === '-begin') {
      if (pending.has(part) || !Number.isInteger(data.count) || data.count < 0) throw new MeasureError(`Invalid begin: ${part}`);
      pending.set(part, { count: data.count, lines: [], records: [] });
    } else {
      const state = pending.get(part);
      if (!state) throw new MeasureError(`Record/end without begin: ${part}`);
      if (match[1] === '-end') {
        if (state.count !== data.count || state.lines.length !== data.count || digest(state.lines) !== data.sha256) {
          throw new MeasureError(`Count/hash mismatch: ${part}`);
        }
        result = mergeParts(result, { [part]: state.records });
        pending.delete(part);
      } else {
        state.lines.push(match[2]);
        const { part: _part, ...record } = data;
        state.records.push(record);
      }
    }
  }
  if (pending.size) throw new MeasureError(`Missing end marker: ${[...pending.keys()].join(', ')}`);
  if (!Object.keys(result).length) throw new MeasureError('No eager measurement parts found');
  return result;
}

const CLASSES = ['stays', 'existing-seam', 'new-seam', 'dead-or-duplicate'];

export function loadClassMaps(paths) {
  const rules = [];
  const catalog = [];
  for (const path of paths) {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(data.rules)) throw new MeasureError(`Class map has no rules: ${path}`);
    catalog.push(...(data.catalog ?? []));
    for (const rule of data.rules) {
      if (typeof rule.pattern !== 'string' || !CLASSES.includes(rule.class) || typeof rule.reason !== 'string') {
        throw new MeasureError(`Invalid class rule in ${path}`);
      }
      rules.push({ ...rule, ruleIndex: rules.length });
    }
  }
  return { rules, catalog, classify: id => rules.find(rule => matchesGlob(id, rule.pattern)) ?? null };
}

function areaOf(id) {
  if (id.startsWith('npm:')) return id;
  const match = id.match(/^(private\/)?src\/(.*)$/);
  if (!match) return id === '(unmapped)' ? id : 'other';
  return `${match[1] ?? ''}src/${match[2].split('/').slice(0, 2).join('/')}`;
}

function pinComparison(pin, bytes) {
  if (!pin) return null;
  return { budgetBytes: pin.budgetBytes, measuredBytes: pin.measuredBytes,
    deltaFromPin: bytes - pin.measuredBytes, deltaFromBudget: bytes - pin.budgetBytes };
}

/** All input dependencies, including the pins, travel in the measured meta part. */
export function buildReport(parts, { classes, groups = [] } = {}) {
  if (groups.length && (!parts.edge || !parts['source-module'])) {
    throw new MeasureError('Group savings require source-module and edge parts');
  }
  const meta = parts.meta ?? [];
  const config = meta.find(row => row.entryId) ?? {};
  const pins = meta.find(row => row.pins)?.pins ?? {};
  const source = parts['source-module'] ?? [];
  const sourceById = new Map(source.map(row => [row.id, row]));
  const main = new Map((parts['bundle-main-module'] ?? []).map(row => [row.id, row]));
  const demo = new Map((parts['bundle-demo-module'] ?? []).map(row => [row.id, row]));
  const allMain = new Map((parts['bundle-main-allchunks'] ?? []).map(row => [row.id, row.bytes]));
  const allDemo = new Map((parts['bundle-demo-allchunks'] ?? []).map(row => [row.id, row.bytes]));
  const bootDemo = new Map((parts['bundle-demo-boot'] ?? []).map(row => [row.id, row.bytes]));
  const ids = new Set([...sourceById.keys(), ...main.keys(), ...demo.keys(), ...allMain.keys(), ...allDemo.keys(), ...bootDemo.keys()]);
  const classify = classes?.classify ?? (id => classes?.rules?.find(rule => matchesGlob(id, rule.pattern)) ?? null);
  const modules = [...ids].sort().map(id => {
    const rule = classify(id);
    const mainBytes = main.get(id)?.bytes ?? 0;
    const demoBytes = demo.get(id)?.bytes ?? 0;
    const inAnyChunk = (allMain.get(id) ?? 0) > 0 || (allDemo.get(id) ?? 0) > 0 || mainBytes > 0 || demoBytes > 0;
    return {
      id, sourceBytes: sourceById.get(id)?.bytes ?? 0, sourceGzip: sourceById.get(id)?.gzip ?? 0,
      mainBytes, mainGzipAlone: main.get(id)?.gzipAlone ?? 0, mainGzipShare: main.get(id)?.gzipShare ?? 0,
      demoBytes, demoGzipAlone: demo.get(id)?.gzipAlone ?? 0, demoGzipShare: demo.get(id)?.gzipShare ?? 0,
      allChunksMain: allMain.get(id) ?? 0, allChunksDemo: allDemo.get(id) ?? 0, bootDemo: bootDemo.get(id) ?? 0,
      notInEntry: sourceById.has(id) && mainBytes === 0 && demoBytes === 0, inAnyChunk,
      class: rule?.class ?? null, seam: rule?.seam ?? null,
      ruleIndex: rule ? (rule.ruleIndex ?? classes.rules.indexOf(rule)) : null,
      conflict: rule?.class === 'dead-or-duplicate' && inAnyChunk && rule.knownDuplicate !== true,
    };
  });
  const checks = [...(parts['source-check'] ?? []), ...(parts['bundle-check'] ?? [])];
  const edges = [...(parts.edge ?? [])].sort((a, b) => compare(edgeKey(a), edgeKey(b)));
  const model = { entryId: config.entryId ?? source[0]?.id, modules: source, protectedEdges: edges };
  const weights = Object.fromEntries(modules.map(row => [row.id, { mainBytes: row.mainBytes, demoBytes: row.demoBytes }]));
  const protectedGroups = [...new Set(parts.edge ? (config.protectedFiles ?? edges.map(edge => edge.from)) : [])].sort().map(id =>
    ({ id, edges: [{ from: id, to: '**' }] }));
  const totals = { source: parts['source-module'] ? {
    metric: config.metric ?? PIN_METRIC,
    files: source.length, bytes: sum(source, 'bytes'), gzip: sum(source, 'gzip'), mappedPercent: 100,
    pin: (config.metric ?? PIN_METRIC) === PIN_METRIC ? pinComparison(pins['eager-source-graph'], sum(source, 'bytes')) : null,
  } : null };
  for (const name of ['main', 'demo']) {
    const value = parts[`bundle-${name}`]?.[0];
    totals[name] = value ? {
      files: (parts[`bundle-${name}-module`] ?? []).filter(row => row.id !== '(unmapped)').length,
      bytes: value.fileBytes, gzip: value.gzip, mappedPercent: value.fileBytes ? 100 * value.mappedBytes / value.fileBytes : 100,
      unmappedBytes: value.unmappedBytes,
      pin: pinComparison(pins[name === 'main' ? 'entry-chunk' : 'demo-entry-chunk'], value.fileBytes),
    } : null;
  }
  const rollup = new Map();
  for (const row of modules) {
    const id = areaOf(row.id);
    const area = rollup.get(id) ?? { id, files: 0, sourceBytes: 0, mainBytes: 0, demoBytes: 0 };
    area.files++;
    for (const key of ['sourceBytes', 'mainBytes', 'demoBytes']) area[key] += row[key];
    rollup.set(id, area);
  }
  const ranking = key => [...modules].sort((a, b) => b[key] - a[key] || byId(a, b)).slice(0, 40);
  return {
    meta, totals, modules,
    notes: { sourceGzip: 'Sum of module-alone gzip sizes; not the gzip of a concatenated graph',
      bundleGzipShare: 'Rounded estimate: chunk gzip times module UTF-8 bytes divided by chunk bytes',
      edges: 'single-edge values are not additive' },
    notInPin: source.flatMap(row => (row.notInPin ?? []).map(item => ({ id: row.id, ...item })))
      .sort((a, b) => byId(a, b) || compare(a.spec, b.spec) || compare(a.kind, b.kind)),
    edges, protectedFileGroups: groupSavings(model, model.entryId, protectedGroups, weights),
    groups: groupSavings(model, model.entryId, groups, weights),
    topContributors: { source: ranking('sourceBytes'), main: ranking('mainBytes'), demo: ranking('demoBytes') },
    areas: [...rollup.values()].sort(byId),
    classification: {
      summary: CLASSES.map(id => {
        const rows = modules.filter(row => row.class === id);
        return { id, files: rows.length, sourceBytes: sum(rows, 'sourceBytes'), mainBytes: sum(rows, 'mainBytes'), demoBytes: sum(rows, 'demoBytes') };
      }),
      unclassified: modules.filter(row => row.class == null).map(row => row.id),
      conflicts: modules.filter(row => row.conflict).map(row => row.id),
    },
    checks,
  };
}

/** Recursively stable keys; measurement arrays are sorted by their producer. */
export function stableJson(value) {
  const ordered = item => Array.isArray(item) ? item.map(ordered) : item && typeof item === 'object'
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, ordered(item[key])])) : item;
  return `${JSON.stringify(ordered(value), null, 2)}\n`;
}

const csvCell = value => {
  const text = value != null && typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
function csv(rows, columns) {
  return `${[columns.map(column => csvCell(column.label ?? column.key)).join(','),
    ...rows.map(row => columns.map(column => csvCell(row[column.key])).join(','))].join('\n')}\n`;
}

export function reportFiles(report, { groups = false } = {}) {
  const columns = keys => keys.map(key => ({ key }));
  const files = {
    'eager-report.json': stableJson(report),
    'eager-modules.csv': csv(report.modules, columns(['id', 'sourceBytes', 'sourceGzip', 'mainBytes', 'mainGzipAlone', 'mainGzipShare',
      'demoBytes', 'demoGzipAlone', 'demoGzipShare', 'allChunksMain', 'allChunksDemo', 'bootDemo', 'notInEntry', 'inAnyChunk', 'class', 'seam', 'ruleIndex', 'conflict'])),
    'eager-edges.csv': csv(report.edges, [{ key: 'from' }, { key: 'to' },
      { key: 'bytes', label: 'exclusive bytes (single-edge values are not additive)' },
      { key: 'gzip', label: 'exclusive gzip (single-edge values are not additive)' }, { key: 'removedCount' }]),
  };
  if (groups) files['eager-groups.csv'] = csv([...report.protectedFileGroups.map(row => ({ ...row, kind: 'protected-file' })),
    ...report.groups.map(row => ({ ...row, kind: 'group' }))],
  columns(['kind', 'id', 'label', 'edges', 'removedIds', 'bytes', 'gzip', 'mainBytes', 'demoBytes']));
  return files;
}

export function writeReport(report, outDir, options) {
  mkdirSync(outDir, { recursive: true });
  for (const [name, text] of Object.entries(reportFiles(report, options))) writeFileSync(resolve(outDir, name), text, 'utf8');
}
