// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// Explicit asset maintenance only. Default: dry run; validate every input before writing.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { readGlb, writeGlb } from './lib/rv-glb.mjs';
import { seedNodeIdsForFile } from '../src/core/engine/rv-node-id-seed.mjs';

// Literal schema-default copies: TS behavior modules cannot be imported by this Node CLI.
// Sources: src/behaviors/{Conveyor,Turntable,ChainTransfer}.ts schema and Agv.ts DEFAULTS
// plus its schema-only Destination/ServiceTime defaults.
export const LIBRARY_COMPONENT_DEFAULTS = {
  Conveyor: { PartLength: 0, PartGap: 50 },
  Turntable: { RotationSpeed: 45, MaxCapacity: 1 },
  ChainTransferUnit: { LiftHeight: 20 },
  Agv: {
    TargetSpeed: 1000, Acceleration: 500, UseAcceleration: true, PathId: '', StartPosition: 0,
    Destination: '', ServiceTime: 0,
    SafetyDistance: 1000, MinGap: 200, LookAhead: 5000, HeadwayGain: 2,
    Deceleration: 500, LateralAcceleration: 500, VehicleLength: 0, VehicleWidth: 0,
    SafetyGap: 300, DockingSpeed: 300, DockingDistance: 500, ScannerFields: true,
    ScannerReactionTime: 0.2, ProtectiveMargin: 200, WarningMargin: 1000,
    AllowReverse: false, ReverseSpeed: 300, Active: true,
  },
};

function refuseGenerated(json) {
  const marker = json.asset?.generator ?? '';
  const generatedExtras = [json.asset, ...(json.scenes ?? []), ...(json.nodes ?? [])].some(holder =>
    [holder?.extras, holder?.extras?.realvirtual].some(extras =>
      Object.entries(extras ?? {}).some(([key, value]) => /^_?(generator|generated|generatedBy)$/i.test(key) && value)));
  // Same generator conventions as Private scripts/lib/library-document-info-check.mjs.
  if (/cad-family-build|cad-build|rv-step-convert|cad-src\/|generator|generated|parametric|solidcraft|openscad|\bgen\.(?:m?js|py)\b|\bbuild[\w-]*\b|scripts\//i.test(marker)
    || generatedExtras
    || json.nodes?.some(node => node.extras?.realvirtual?.ParametricComponent)) {
    throw new Error(`Generated GLB (${marker || 'generator stamp'}): rebuild with its generator (files-models rule 3)`);
  }
}

/** Pure, idempotent stamp. A null type normalizes only the root (e.g. PalletSink). */
export function stampLibraryComponent(bytes, { type = null, defaultsFromSchema = false } = {}) {
  if (type !== null && !Object.hasOwn(LIBRARY_COMPONENT_DEFAULTS, type)) throw new Error(`Unsupported library component type: ${type}`);
  const { json, rest } = readGlb(bytes);
  refuseGenerated(json);
  const original = structuredClone(json);
  const scene = json.scenes?.[json.scene ?? 0];
  if (!scene || scene.nodes?.length !== 1 || !json.nodes?.[scene.nodes[0]]) {
    throw new Error('Library asset must have exactly one root node in its default scene');
  }
  const root = json.nodes[scene.nodes[0]];
  // MUST precede all mutations: preserve the loader's complete collision handling.
  const seed = seedNodeIdsForFile(json);
  if (seed.duplicates.length) throw new Error('Duplicate authored NodeIds: repair the source before stamping');
  let nodeIds = 0;
  const authorId = (holder, id) => {
    if (!id) return;
    const rv = ((holder.extras ??= {}).realvirtual ??= {});
    if (typeof rv.NodeId !== 'string' || !rv.NodeId) { rv.NodeId = id; nodeIds++; }
  };
  json.nodes.forEach((node, i) => authorId(node, seed.ids[i]));
  authorId(scene, seed.rootId);

  // The root keeps its own transform and its children: a placement replaces the root transform
  // of its content, so the parts must stay exactly where they were relative to the root. Moving
  // the root TRS into a child (the first version, plan-2667 P1) made that authoring offset take
  // effect in every placement (RollConveyor-3m moved 0.89 m, LOP/orchestrator 06.12.).
  // Only geometry the root draws itself moves into an identity child, so the root is a pure node.
  const owned = ['mesh', 'skin', 'weights', 'camera'].filter(key => Object.hasOwn(root, key));
  if (owned.length) {
    const body = { name: 'Body' }; // omitted TRS/matrix is glTF's identity transform
    for (const key of owned) { body[key] = root[key]; delete root[key]; }
    const index = json.nodes.length;
    json.nodes.push(body);
    root.children = [...(root.children ?? []), index];
    // Give the new body an id without changing any saved original identity.
    authorId(body, seedNodeIdsForFile(json).ids[index]);
  }

  if (type) {
    const rv = ((root.extras ??= {}).realvirtual ??= {});
    const current = rv[type];
    if (current !== undefined && (!current || typeof current !== 'object' || Array.isArray(current))) {
      throw new Error(`Invalid existing ${type} payload`);
    }
    // Authored values win; --defaults-from-schema fills missing fields only.
    rv[type] = {
      _fullTypeName: `realvirtual.${type}`, _version: 1,
      ...(defaultsFromSchema ? structuredClone(LIBRARY_COMPONENT_DEFAULTS[type]) : {}),
      ...current,
    };
  }
  const changed = !isDeepStrictEqual(original, json);
  return {
    buffer: changed ? writeGlb(json, rest) : bytes, changed,
    summary: { nodeIds, collisions: seed.collisions.length, bodyInserted: owned.length > 0,
      payload: type && !isDeepStrictEqual(original.nodes[scene.nodes[0]]?.extras?.realvirtual?.[type], root.extras?.realvirtual?.[type]) ? type : null },
  };
}

/** CLI entry point, also used by synthetic-file tests. No writes without --write. */
export function runStampCli(args, log = console.log) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    type: { type: 'string' }, 'defaults-from-schema': { type: 'boolean' },
    'neutral-root-only': { type: 'boolean' }, write: { type: 'boolean' }, manifest: { type: 'string' },
  } });
  if (!positionals.length || Boolean(values.type) === Boolean(values['neutral-root-only'])
    || (values['neutral-root-only'] && values['defaults-from-schema'])) {
    throw new Error('Usage: stamp-library-components.mjs (--type <Type> [--defaults-from-schema] | --neutral-root-only) <file.glb>... [--write] [--manifest <project.json>]');
  }
  const paths = positionals.map(file => resolve(file));
  if (new Set(paths.map(file => file.toLowerCase())).size !== paths.length) throw new Error('Duplicate input file');
  const manifestPath = values.manifest ? resolve(values.manifest) : null;
  const manifestText = manifestPath ? readFileSync(manifestPath, 'utf8') : null;
  const manifest = manifestText ? JSON.parse(manifestText) : null;
  if (manifestPath && (!manifest || !Array.isArray(manifest.documents))) throw new Error('Manifest must have documents[]');
  const originalManifest = manifest ? structuredClone(manifest) : null;
  const plans = paths.map(file => {
    if (!/\.glb$/i.test(file)) throw new Error(`Expected .glb input: ${file}`);
    const result = stampLibraryComponent(readFileSync(file), {
      type: values.type ?? null, defaultsFromSchema: values['defaults-from-schema'] ?? false,
    });
    let metadataChanged = false;
    let componentTypeChanged = false;
    if (manifest) {
      const rows = manifest.documents.filter(doc => typeof doc.path === 'string'
        && resolve(dirname(manifestPath), doc.path).toLowerCase() === file.toLowerCase());
      if (rows.length !== 1) throw new Error(`Expected exactly one manifest document for ${file}, found ${rows.length}`);
      const metadata = { sha256: createHash('sha256').update(result.buffer).digest('hex'), sizeBytes: result.buffer.length };
      metadataChanged = rows[0].sha256 !== metadata.sha256 || rows[0].sizeBytes !== metadata.sizeBytes;
      Object.assign(rows[0], metadata);
      if (values.type) {
        componentTypeChanged = rows[0].componentType !== values.type;
        if (Object.hasOwn(rows[0], 'componentType')) {
          rows[0].componentType = values.type;
        } else {
          manifest.documents[manifest.documents.indexOf(rows[0])] = Object.fromEntries(
            Object.entries(rows[0]).flatMap(([key, value]) => key === 'sizeBytes'
              ? [[key, value], ['componentType', values.type]] : [[key, value]]),
          );
        }
      }
    }
    return { file, ...result, metadataChanged, componentTypeChanged };
  });
  for (const plan of plans) {
    log(`${values.write ? 'write' : 'dry-run'} ${plan.file}: ${plan.changed ? JSON.stringify(plan.summary) : 'unchanged'}; manifest ${plan.metadataChanged ? 'hash/size updated' : 'hash/size unchanged'}${plan.componentTypeChanged ? `; componentType -> ${values.type}` : ''}`);
  }
  const manifestChanged = manifest && !isDeepStrictEqual(originalManifest, manifest);
  if (values.write) {
    for (const plan of plans) if (plan.changed) writeFileSync(plan.file, plan.buffer);
    if (manifestChanged) writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  }
  return { plans, manifestChanged: Boolean(manifestChanged) };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { runStampCli(process.argv.slice(2)); }
  catch (error) { console.error(`[stamp-library-components] ${error.message}`); process.exitCode = 1; }
}
