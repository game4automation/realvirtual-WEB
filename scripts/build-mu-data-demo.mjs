// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * build-mu-data-demo.mjs - generate `projects/Development/models/MUDataDemo.glb` (private dev space) and
 * register it as a document of that project (plan-2328).
 *
 * The demo shows MU data end to end on one belt, built rather than modelled (the point is the rv_extras):
 *
 *   Source (MU template with MUData Barcode + Variant) -> belt -> WriterStation (MUDataWriter, SN-{counter})
 *   -> nested order writers (SimTime and JSON) -> readers for Variant, order.qty and order -> Sink
 *
 * Signals (Signals/...): ReaderTrigger is a PLC OUTPUT (written by the PLC, read by the reader); Busy, ReadOK,
 * NoRead, DataInt and ReadCount are PLC INPUTS written by the reader. 30 % of the reads fail (NoRead).
 * References are stored as paths, the Unity export form; the loader migrates them to node ids on load.
 *
 *   node scripts/build-mu-data-demo.mjs            # write GLB + project.json
 *   node scripts/build-mu-data-demo.mjs --check    # build only, print stats
 */

import { assertNoSchemaValueViolations } from './lib/rv-schema-value-check.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Document, NodeIO } from '@gltf-transform/core';
import { stableDocumentId } from './_rv-manifest.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const OUT_GLB = resolve(ROOT, '../realvirtual-WebViewer-Private~/projects/Development/models/MUDataDemo.glb');
const PROJECT_JSON = resolve(ROOT, '../realvirtual-WebViewer-Private~/projects/Development/project.json');
const DOC_PATH = 'models/MUDataDemo.glb';
const DOC_ID = stableDocumentId(DOC_PATH);

// The description belongs INSIDE the GLB (scenes[0].extras.realvirtual.DocumentInfo, see rv-document-info.ts);
// the project.json row is only a cache of it. Both come from this one constant, or the next project open
// would drop the manifest-only text.
const DOCUMENT_INFO = {
  v: 1,
  summary: 'Local MU data on one belt: barcode and variant, a nested order, simulation-time and JSON writers, plus readers reporting Variant, order.qty and the order subtree to PLC signals. No cloud; data stays with the user.',
  description: 'Check: (1) labels above the MUs show Barcode SN-1, SN-2 ... after the writer station; '
    + '(2) in the signals panel ReaderReadOK or ReaderNoRead pulses after each MU passes the reader (30 % no-read), ReaderDataInt shows the Variant, ReaderReadCount rises; '
    + '(3) OrderQty shows 3 and OrderJson the complete order including the JSON payload; '
    + '(4) select a clone MU: timing.entered shows simulation seconds and order.payload is an object.',
  updatedAt: '2026-11-17T00:00:00.000Z',
  updatedBy: 'realvirtual',
};

const CR = (path, componentType) => ({ type: 'ComponentReference', path, componentType: `realvirtual.${componentType}` });

function boxData(sx, sy, sz) {
  const hx = sx / 2, hy = sy / 2, hz = sz / 2;
  const faces = [
    [[1, 0, 0], [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]]],
    [[-1, 0, 0], [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]]],
    [[0, 1, 0], [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]]],
    [[0, -1, 0], [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]]],
    [[0, 0, 1], [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]]],
    [[0, 0, -1], [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]]],
  ];
  const position = [], normal = [], index = [];
  faces.forEach(([n, quad], f) => {
    for (const v of quad) { position.push(...v); normal.push(...n); }
    const o = f * 4; index.push(o, o + 1, o + 2, o, o + 2, o + 3);
  });
  return { position: new Float32Array(position), normal: new Float32Array(normal), index: new Uint16Array(index) };
}

export function buildMuDataDemo() {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const scene = doc.createScene('MUDataDemo');
  scene.setExtras({ realvirtual: { DocumentInfo: { ...DOCUMENT_INFO } } });
  const material = (name, rgba, alpha) => {
    const m = doc.createMaterial(name).setBaseColorFactor(rgba).setMetallicFactor(0).setRoughnessFactor(0.8);
    if (alpha) m.setAlphaMode('BLEND');
    return m;
  };
  const mats = {
    belt: material('Belt', [0.35, 0.37, 0.4, 1]),
    part: material('Part', [0.28, 0.6, 0.85, 1]),
    station: material('Station', [0.95, 0.7, 0.2, 0.25], true),
    sink: material('Sink', [0.8, 0.3, 0.3, 1]),
  };
  const meshes = new Map();
  const boxNode = (name, size, pos, mat, extras) => {
    const key = `${size.join('x')}|${mat.getName()}`;
    let mesh = meshes.get(key);
    if (!mesh) {
      const d = boxData(...size);
      const prim = doc.createPrimitive()
        .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(d.position).setBuffer(buffer))
        .setAttribute('NORMAL', doc.createAccessor().setType('VEC3').setArray(d.normal).setBuffer(buffer))
        .setIndices(doc.createAccessor().setType('SCALAR').setArray(d.index).setBuffer(buffer))
        .setMaterial(mat);
      mesh = doc.createMesh(`${mat.getName()}_${key}`).addPrimitive(prim);
      meshes.set(key, mesh);
    }
    const node = doc.createNode(name).setMesh(mesh).setTranslation(pos);
    if (extras) node.setExtras({ realvirtual: extras });
    scene.addChild(node);
    return node;
  };
  const plain = (name, pos, extras, parent = scene) => {
    const node = doc.createNode(name).setTranslation(pos);
    if (extras) node.setExtras({ realvirtual: extras });
    parent.addChild(node);
    return node;
  };

  const fields = [
    { Name: 'Barcode', Type: 'Text', Default: '', ShowOnLabel: true },
    { Name: 'Variant', Type: 'Int', Default: 1, ShowOnLabel: true },
  ];
  boxNode('Part', [0.25, 0.25, 0.25], [-1.5, 0.325, 0], mats.part, { MU: {}, MUData: {
    Fields: fields,
    Data: JSON.stringify({ order: { id: 'A-1001', qty: 3, route: ['weld', 'test'] } }),
    Schema: JSON.stringify({ type: 'object', properties: { order: { type: 'object', properties: {
      id: { type: 'string' }, qty: { type: 'integer' }, route: { type: 'array', items: { type: 'string' } },
    } } } }),
    LabelPaths: ['order.id', 'order.qty', 'timing.entered'],
  } });
  plain('Source', [0, 0.325, 0.2], {
    Source: { Enabled: true, ThisObjectAsMU: 'Part', AutomaticGeneration: false, GenerateMU: false, Interval: 4, StartInterval: 1 },
  });
  boxNode('Belt', [0.6, 0.1, 4.0], [0, 0.15, 2.0], mats.belt, {
    Drive: { Direction: 'LinearZ', TargetSpeed: 300, JogForward: true },
    TransportSurface: { TransportDirection: { x: 0, y: 0, z: 1 } },
  });
  boxNode('WriterStation', [0.5, 0.4, 0.3], [0, 0.4, 1.0], mats.station, {
    Sensor: {},
    MUDataWriter: {
      Sensor: CR('WriterStation', 'Sensor'), Field: 'Barcode', Source: 'Pattern', Pattern: 'SN-{counter}',
      CounterStart: 1, TriggerOnEnter: true,
    },
  });
  boxNode('VariantStation', [0.5, 0.4, 0.3], [0, 0.4, 1.7], mats.station, {
    Sensor: {},
    MUDataWriter: {
      Sensor: CR('VariantStation', 'Sensor'), Field: 'Variant', Source: 'Counter', CounterStart: 1, TriggerOnEnter: true,
    },
  });
  boxNode('TimeStation', [0.5, 0.4, 0.15], [0, 0.4, 2.0], mats.station, {
    Sensor: {}, MUDataWriter: { Sensor: null, Field: 'timing.entered', Source: 'SimTime', TriggerOnEnter: true },
  });
  boxNode('JsonStation', [0.5, 0.4, 0.15], [0, 0.4, 2.3], mats.station, {
    Sensor: {}, MUDataWriter: { Sensor: null, Field: 'order.payload', Source: 'Constant', TextAs: 'Json',
      Constant: '{"batch":"B-7","priority":true}', TriggerOnEnter: true },
  });
  const signals = plain('Signals', [0, 0, 0]);
  const sig = (name, type) => plain(name, [0, 0, 0], { [type]: { Name: name } }, signals);
  sig('ReaderTrigger', 'PLCOutputBool');
  sig('ReaderBusy', 'PLCInputBool');
  sig('ReaderReadOK', 'PLCInputBool');
  sig('ReaderNoRead', 'PLCInputBool');
  sig('ReaderDataInt', 'PLCInputInt');
  sig('ReaderReadCount', 'PLCInputInt');
  // Authored identities for the new signal references; regeneration keeps their addresses stable.
  const qtyId = 'ca9d87aa-7062-4ed7-82cb-f296e0ce8551';
  const orderId = '5f276d60-0944-4a95-bc22-2d3ca10cc3bb';
  plain('OrderQty', [0, 0, 0], { NodeId: qtyId, PLCInputInt: { Name: 'OrderQty' } }, signals);
  plain('OrderJson', [0, 0, 0], { NodeId: orderId, PLCInputText: { Name: 'OrderJson', MaxLength: 2048, Status: { Value: '' } } }, signals);
  boxNode('ReaderStation', [0.5, 0.4, 0.3], [0, 0.4, 2.6], mats.station, {
    Sensor: {},
    BarcodeReader: {
      Sensor: CR('ReaderStation', 'Sensor'), Field: 'Variant', ReadTime: 0.5, NoReadRate: 30, TriggerOnEnter: true,
      Trigger: CR('Signals/ReaderTrigger', 'PLCOutputBool'),
      Busy: CR('Signals/ReaderBusy', 'PLCInputBool'), ReadOK: CR('Signals/ReaderReadOK', 'PLCInputBool'),
      NoRead: CR('Signals/ReaderNoRead', 'PLCInputBool'), DataInt: CR('Signals/ReaderDataInt', 'PLCInputInt'),
      ReadCount: CR('Signals/ReaderReadCount', 'PLCInputInt'),
    },
  });
  boxNode('OrderQtyStation', [0.5, 0.4, 0.15], [0, 0.4, 3.1], mats.station, {
    Sensor: {}, BarcodeReader: { Sensor: null, Field: 'order.qty', ReadTime: 0, NoReadRate: 0, TriggerOnEnter: true,
      DataInt: { type: 'ComponentReference', address: `#${qtyId}`, componentType: 'realvirtual.PLCInputInt' } },
  });
  boxNode('OrderJsonStation', [0.5, 0.4, 0.15], [0, 0.4, 3.6], mats.station, {
    Sensor: {}, BarcodeReader: { Sensor: null, Field: 'order', ReadTime: 0, NoReadRate: 0, TriggerOnEnter: true,
      DataText: { type: 'ComponentReference', address: `#${orderId}`, componentType: 'realvirtual.PLCInputText' } },
  });
  boxNode('Sink', [0.5, 0.4, 0.1], [0, 0.4, 3.95], mats.sink, {
    Sink: {}, BoxCollider: { center: { x: 0, y: 0, z: 0 }, size: { x: 0.5, y: 0.4, z: 0.1 } },
  });
  return doc;
}

export async function buildGlb() {
  const io = new NodeIO();
  const doc = buildMuDataDemo();
  assertNoSchemaValueViolations((await io.writeJSON(doc)).json, OUT_GLB);
  const bytes = await io.writeBinary(doc);
  return Buffer.from(bytes);
}

export function registerInProject(glb) {
  const project = JSON.parse(readFileSync(PROJECT_JSON, 'utf8'));
  const sha256 = createHash('sha256').update(glb).digest('hex');
  const entry = {
    id: DOC_ID,
    path: DOC_PATH, section: 'models',
    name: 'MU data demo (barcode writer and reader)',
    mode: 'commissioning',
    classification: { v: 1, level: 'scene' },
    sizeBytes: glb.length,
    mtimeMs: Date.now(),
    sha256,
    documentInfo: { ...DOCUMENT_INFO },
    extrasScan: 2,
  };
  const i = project.documents.findIndex((d) => d.path === DOC_PATH);
  if (i >= 0) project.documents[i] = entry;
  else {
    const mdAt = project.documents.findIndex((d) => String(d.path).endsWith('.md'));
    if (mdAt >= 0) project.documents.splice(mdAt, 0, entry); else project.documents.push(entry);
  }
  project.modifiedAt = new Date().toISOString();
  return { project, sha256 };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const glb = await buildGlb();
  const { project, sha256 } = registerInProject(glb);
  console.log(`glb ${glb.length} bytes, sha256 ${sha256.slice(0, 16)}..., doc id ${DOC_ID}`);
  if (!process.argv.includes('--check')) {
    writeFileSync(OUT_GLB, glb);
    writeFileSync(PROJECT_JSON, `${JSON.stringify(project, null, 2)}\n`);
    console.log(`written: ${OUT_GLB}\nupdated: ${PROJECT_JSON}`);
  }
}
