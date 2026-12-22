// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, vi, describe, expect, it } from 'vitest';
import { estimateBlueprint, blueprintNodes, validateBlueprint, type Blueprint, type BlueprintLimits, type BlueprintOp } from '../src/core/engine/rv-parametric-blueprint';
import { validatePlan } from '../src/core/engine/rv-parametric-generator';

const part = (name = 'Body') => ({ name, positionMm: [0,0,0] as [number,number,number] });
const box: BlueprintOp = { op: 'box', into: 'Body', dimsMm: { x: 10, y: 20, z: 30 } };
const bp = (ops: BlueprintOp[] = [box]): Blueprint => ({ version: 1, parts: [part()], ops });
const data = { outline: [1,2, 7,2, 7,5, 1,5], hole: [2,3, 2,4, 3,4, 3,3], profile: [1,0, 3,8], path: [0,0,0, 0,10,0, 10,10,0], positions: [0,0,0, 1,0,0, 0,1,0], indices: [0,1,2] };

describe('part-A blueprint schema', () => {
  it('copies every supported op, part field and data without mutating input', () => {
    const raw: Blueprint = { version: 1, parts: [{ ...part(), material: 'Steel', pivotMm: [1,2,3], rotationDeg: [10,20,30], role: 'visual' }, part('Other')], data,
      ops: [box, { op:'cylinder', into:'Body', dimsMm:{ bottomDiameter:8, topDiameter:4, height:9 }, segments:8 },
        { op:'sphere', into:'Body', dimsMm:{ diameter:8 }, segments:8 },
        { op:'shape', id:'s', outline:'outline', holes:['hole'] }, { op:'extrude', into:'Body', shape:'s', depthMm:5, chamferMm:1 },
        { op:'lathe', into:'Body', profile:'profile', segments:8, angleDeg:180 }, { op:'sweep', into:'Body', shape:'s', path:'path', closed:true },
        { op:'rawMesh', into:'Body', positions:'positions', indices:'indices' }, { op:'transform', target:'Body', scale:[2,1,1], positionMm:[1,2,3], rotationDeg:[4,5,6] },
        { op:'mirror', target:'Body', axis:'x' }, { op:'arrayLinear', target:'Body', count:2, stepMm:[10,0,0] },
        { op:'arrayCircular', target:'Other', count:2, axis:'y', angleDeg:180 }, { op:'creaseAngle', target:'Body', deg:45 }] };
    const before = JSON.stringify(raw);
    const checked = validateBlueprint(raw);
    expect(checked).toHaveProperty('blueprint');
    expect(JSON.stringify(raw)).toBe(before);
    if ('blueprint' in checked) expect(checked.blueprint.data!.outline).not.toBe(data.outline);
    expect(validateBlueprint({ ...bp(), parts:[part(),part('Other')], ops:[box,{op:'merge',into:'Other',from:['Body']}] })).toHaveProperty('blueprint');
  });
  it.each([null, {}, { ...bp(), version:2 }, { ...bp(), labels:[] }, { ...bp(), lamp:{} },
    { ...bp(), parts:[{...part(), lamp:{}}] }, { ...bp(), data:{ bad:[NaN] } },
    { ...bp(), parts:[{...part(), pivotMm:[0, Infinity, 0]}] },
    { ...bp(), ops:[{...box, dimsMm:{x:0,y:1,z:1}}] },
    { ...bp(), ops:[{op:'rawMesh',into:'Body',positions:'positions',indices:'indices'}],data:{...data,indices:[0,1,99]} },
    { ...bp(), ops:[{op:'sweep',into:'Body',shape:'missing',path:'path'}],data },
    { ...bp(), parts:[{...part(),role:'snap'}] },
  ])('rejects malformed, future or non-finite input %#', raw => {
    expect(validateBlueprint(raw)).toHaveProperty('error.code','blueprint-invalid');
  });
  it('is throw-free even for a throwing input accessor', () => {
    expect(validateBlueprint({ get version() { throw new Error('bad accessor'); } })).toHaveProperty('error.code','blueprint-invalid');
  });
  it.each([
    ['maxParts',0,bp()], ['maxOps',0,bp()], ['maxStringLength',3,bp()],
    ['maxDataNumbers',2,{...bp(),data}], ['maxContourPoints',3,{...bp([{op:'shape',id:'s',outline:'outline'}]),data}],
    ['maxArrayCount',1,bp([box,{op:'arrayLinear',target:'Body',count:2,stepMm:[1,0,0]}])],
    ['maxSegments',4,bp([{op:'sphere',into:'Body',dimsMm:{diameter:1},segments:8}])],
    ['maxVertices',35,bp()], ['maxIntermediateVertices',71,bp()], ['maxMemoryBytes',100,bp()],
  ] as [keyof BlueprintLimits,number,Blueprint][])('reports %s as blueprint-limit without truncation', (key,value,raw) => {
    const before = JSON.stringify(raw);
    expect(validateBlueprint(raw,{[key]:value})).toHaveProperty('error.code','blueprint-limit');
    expect(JSON.stringify(raw)).toBe(before);
  });
  it('catches multiplicative arrays and segments × contour before geometry', () => {
    expect(validatePlan({blueprint:bp([{op:'sphere',into:'Body',dimsMm:{diameter:1},segments:256}])},[])).toHaveProperty('error.code','blueprint-limit');
    expect(validateBlueprint(bp([box,{op:'arrayLinear',target:'Body',count:20,stepMm:[1,0,0]},
      {op:'arrayLinear',target:'Body',count:20,stepMm:[0,1,0]}]))).toHaveProperty('error'); // stable-name collision
    expect(validateBlueprint(bp([box,{op:'arrayLinear',target:'Body',count:100,stepMm:[1,0,0]}]),{maxVertices:1000})).toHaveProperty('error.code','blueprint-limit');
    expect(validateBlueprint({...bp([{op:'shape',id:'s',outline:'outline'},{op:'sweep',into:'Body',shape:'s',path:'path'}]),data}, {maxVertices:100})).toHaveProperty('error.code','blueprint-limit');
    expect(validateBlueprint(bp([]),{maxMemoryBytes:1})).toHaveProperty('error.code','blueprint-limit');
    const shapes: BlueprintOp[] = Array.from({length:20},(_,i)=>({op:'shape',id:`s${i}`,outline:'outline'}));
    expect(validateBlueprint({...bp(shapes),data},{maxMemoryBytes:20_000})).toHaveProperty('error.code','blueprint-limit');
  });
  it('requires unique, acyclic parts and deterministic copy names', () => {
    expect(validateBlueprint({...bp(),parts:[part(),part()]})).toHaveProperty('error.code','blueprint-invalid');
    expect(validateBlueprint({...bp(),parts:[{...part(),parent:'Other'},{...part('Other'),parent:'Body'}]})).toHaveProperty('error.code','blueprint-invalid');
    expect(validateBlueprint({...bp([box,{op:'arrayLinear',target:'Body',count:2,stepMm:[1,0,0]}]),parts:[part(),part('Body_0')]})).toHaveProperty('error.code','blueprint-invalid');
    const checked=validateBlueprint(bp([box,{op:'arrayLinear',target:'Body',count:2,stepMm:[1,0,0]}]));
    if ('error' in checked) throw Error(checked.error.message);
    expect(blueprintNodes(checked.blueprint).map(p=>p.name)).toEqual(['Body','Body_0','Body_1']);
  });
  it('refuses merging roles, children or components and references without stable names', () => {
    const merge: Blueprint = {...bp([box,{op:'merge',into:'Other',from:['Body']}]),parts:[part(),part('Other')]};
    expect(validateBlueprint({...merge,parts:[{...part(),role:'visual'},part('Other')]})).toHaveProperty('error.code','blueprint-invalid');
    expect(validateBlueprint({...merge,parts:[part(),part('Other'),{...part('Child'),parent:'Body'}]})).toHaveProperty('error.code','blueprint-invalid');
    expect(validatePlan({blueprint:merge,components:[{node:'Body',type:'Lamp'}]},[])).toHaveProperty('error.code','blueprint-invalid');
    expect(validatePlan({blueprint:bp(),components:[{node:'BodyMesh',type:'Lamp'}]},[])).toHaveProperty('error.message',expect.stringContaining('stable'));
    expect(validatePlan({blueprint:bp(),nodes:[{name:'Child',parent:'BodyMesh',positionMm:[0,0,0]}]},[])).toHaveProperty('error.message',expect.stringContaining('stable'));
    expect(validatePlan({blueprint:bp([box,{op:'arrayLinear',target:'Body',count:1,stepMm:[1,0,0]}]),components:[{node:'Body_0',type:'Lamp'}]},[])).toHaveProperty('plan');
  });
});


describe('development shape operations', () => {
  const shape = {op:'shape',id:'s',outline:'outline'} as const;
  const extrude = {op:'extrude',into:'Body',shape:'s',height:5} as const;
  const sweep = {op:'sweep',into:'Body',shape:'s',path:'rise',frame:'up'} as const;
  const offset = {op:'offset',id:'b',path:'outline',delta:.25} as const;
  const revolve = {op:'revolve',into:'Body',profile:'profile'} as const;
  const make = (...ops: BlueprintOp[]): Blueprint => ({...bp(ops),data:{...data,b:[0,0,0,0],rise:[0,0,0,0,3,40,30,7,70,80,10,70]}});
  beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__',['parametric.shapeOps']); });
  afterEach(() => { vi.unstubAllGlobals(); });
  it('requires the gate even for explicit defaults and aliases', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__',[]);
    for (const op of [offset,revolve,{...shape,id:'t',bulges:'b'},{...shape,id:'t',cornerRadiusMm:0},
      {...shape,id:'t',holes:['hole'],holeBulges:['b']},extrude,
      {op:'extrude',into:'Body',shape:'s',depthMm:5,scaleTop:1},sweep,{...sweep,frame:'frenet'}] as BlueprintOp[]) {
      expect(validateBlueprint(make(shape,op))).toMatchObject({error:{code:'blueprint-invalid',message:expect.stringContaining('parametric.shapeOps')}});
    }
    expect(validateBlueprint(make(shape,{op:'extrude',into:'Body',shape:'s',depthMm:5}))).toHaveProperty('blueprint');
  });
  it('accepts a legacy raw mesh merge and crease near the memory limit', () => {
    const raw = {op:'rawMesh',positions:'p',indices:'ix'} as const;
    const plan: Blueprint = {version:1,parts:[part(),part('Other')],
      data:{p:Array.from({length:30_000},(_,i) => i), ix:Array.from({length:30_000},(_,i) => i%10_000)},
      ops:[{...raw,into:'Body'},{...raw,into:'Other'},{op:'merge',into:'Body',from:['Other']},
        {op:'creaseAngle',target:'Body',deg:30}]};
    expect(validateBlueprint(plan)).toMatchObject({estimate:{
      vertices:60_000,intermediateVertices:380_000,memoryBytes:62_737_408,
    }});
  });
  it('locates estimate failures at the offending operation and preserves station and limit details', () => {
    const legacy = {op:'sweep',into:'Body',shape:'s',path:'rise'} as const;
    expect(validateBlueprint(make(shape,legacy,box),{maxSegments:23})).toMatchObject({
      error:{code:'blueprint-limit',message:'blueprint.ops[1] (sweep): sweep steps exceed maxSegments'},
    });
    expect(validateBlueprint(make(shape,box),{maxContourPoints:3})).toMatchObject({
      error:{code:'blueprint-limit',message:'blueprint.ops[0] (shape s): shape exceeds maxContourPoints'},
    });
    expect(validateBlueprint({...make(shape,sweep,box),data:{...data,rise:[0,0,0,10,0,0,10,1,0]}})).toMatchObject({
      error:{code:'blueprint-invalid',message:expect.stringContaining('blueprint.ops[1] (sweep): sweep station 1')},
    });
  });
  it('validates options, pairs of aliases and disallowed combinations', () => {
    expect(validateBlueprint(make({...shape,cornerRadiusMm:.2,bulges:'b',holes:['hole'],holeBulges:['b']},
      {...extrude,depthMm:5,scaleTop:[1,1],chamferMm:.1},sweep,offset,{...extrude,shape:'b',scaleTop:4},revolve))).toHaveProperty('blueprint');
    for (const op of [{...offset,closed:true,endType:'round'},{...offset,delta:0},{...offset,closed:1},{...offset,joinType:'arc'},
      {...offset,endType:'flat'},{...offset,bulges:'missing'},{...offset,id:'s'},{...extrude,height:0},{...extrude,depthMm:4},
      {...extrude,scaleTop:2,bevelMm:1},{...extrude,scaleTop:[1,2],chamferMm:1},
      ...[0,4.01,[1],[-1,1],[1,1,1],Infinity,null].map(scaleTop => ({...extrude,scaleTop})),
      {...revolve,circularSegments:3.5},{...revolve,revolveDegrees:0},{...revolve,revolveDegrees:361},
      {...sweep,frame:'vertical'},{...sweep,path:'path'},{...shape,id:'t',cornerRadiusMm:-1},{...shape,id:'t',holeBulges:['b']},
      {...shape,id:'t',bulges:'outline'},{...extrude,twistDegrees:15},{...extrude,nDivisions:2}]) {
      expect(validateBlueprint({...make(shape),ops:[shape,op]}),JSON.stringify(op)).toHaveProperty('error.code','blueprint-invalid');
    }
    expect(validateBlueprint(make({...revolve,circularSegments:513}))).toHaveProperty('error.code','blueprint-limit');
    expect(validateBlueprint(make({...revolve,revolveDegrees:91}))).toHaveProperty('estimate.operations.0.steps',9);
    expect(validateBlueprint(make(shape,sweep),{maxSegments:2})).toHaveProperty('error.code','blueprint-limit');
  });
  it('counts upright spans including the closing edge after station coalescing', () => {
    const stations = Array.from({length:513},(_,i) => [i,0,0]).flat();
    const plan = (rise: number[],closed: boolean) => ({...make(shape,{...sweep,closed}),data:{...data,rise}});
    expect(validateBlueprint(plan(stations,false))).toHaveProperty('blueprint');
    expect(validateBlueprint(plan([...stations,513,0,0],false))).toHaveProperty('error.code','blueprint-limit');
    const loop = Array.from({length:512},(_,i) => [100*Math.cos(i*Math.PI/256),0,100*Math.sin(i*Math.PI/256)]).flat();
    expect(validateBlueprint(plan([...loop,100,0,0],true))).toHaveProperty('blueprint');
    expect(validateBlueprint(plan([...loop,100,0,-.6],true))).toHaveProperty('error.code','blueprint-limit');
  });
  it('limits overlapping intervals before Z filtering and includes holes in the point budget', () => {
    const zigzag = Array.from({length:2046},(_,i) => [i%2*10,i]).flat().concat(-1,2045,-1,0);
    expect(validateBlueprint({...make(shape,extrude),data:{outline:zigzag}})).toMatchObject({
      error:{code:'blueprint-limit',message:expect.stringContaining('maxSegmentPairTests')},
    });
    const plate = make({...shape,holes:['hole'],cornerRadiusMm:0},extrude);
    expect(validateBlueprint(plate,{maxContourPoints:8})).toHaveProperty('blueprint');
    expect(validateBlueprint(plate,{maxContourPoints:7})).toHaveProperty('error.code','blueprint-limit');
  });
  it('counts the closing station only on the legacy path and keeps open endpoints', () => {
    const path = [0,0,0, 0,0,20, 20,0,20, 20,0,0];
    const plan = (d: number, frame?: 'up' | 'frenet', closed = true) => ({
      ...make(shape,{op:'sweep',shape:'s',into:'Body',path:'p',closed,...(frame && {frame})}),
      data:{outline:data.outline,p:[...path,d,0,0]},
    });
    const limit = {maxContourPoints:4};
    for (const frame of ['up','frenet'] as const) {
      expect(validateBlueprint(plan(1e-6,frame),limit)).toHaveProperty('blueprint');
      expect(validateBlueprint(plan(1.1e-6,frame),limit)).toHaveProperty('error.code','blueprint-limit');
      expect(validateBlueprint(plan(0,frame,false),limit)).toHaveProperty('error.code','blueprint-limit');
    }
    expect(validateBlueprint(plan(0),limit)).toHaveProperty('error.code','blueprint-limit');
    expect(validateBlueprint(plan(0))).toHaveProperty('estimate.operations.1.steps',40);
  });
  it('checks each aggregate at the bound and at one unit over', () => {
    const plan = make(offset,{...extrude,shape:'b'},revolve,shape,sweep);
    const e = estimateBlueprint(plan);
    expect(e.memoryBytes).toBeGreaterThanOrEqual(e.bufferBytes+8*e.jsNumbers);
    for (const [key,n] of [['maxVertices',e.vertices],['maxIntermediateVertices',e.intermediateVertices],
      ['maxMemoryBytes',e.memoryBytes]] as const) {
      expect(validateBlueprint(plan,{[key]:n})).toHaveProperty('blueprint');
      expect(validateBlueprint(plan,{[key]:n-1})).toHaveProperty('error.code','blueprint-limit');
    }
  });
  it('reuses one 2048-point validation across consumers and revalidation, including the pair budget', () => {
    const outline = Array.from({length:2048},(_,i) => [Math.cos(i*Math.PI/1024),Math.sin(i*Math.PI/1024)]).flat();
    const raw = {...make(shape,extrude,extrude),data:{outline}};
    const first = validateBlueprint(raw);
    if ('error' in first) throw Error(first.error.message);
    const c = first.estimate.operations[0].contour!;
    expect(c.pairTests).toBeGreaterThan(0);
    expect(c.pairTests).toBeLessThan(262144);
    for (const op of first.estimate.operations) expect(op.contour).toBe(c);
    const second = validateBlueprint(first.blueprint);
    if ('error' in second) throw Error(second.error.message);
    expect(second.estimate.operations[1].contour).toBe(c);
    expect(validateBlueprint(raw,{maxSegmentPairTests:c.pairTests})).toHaveProperty('blueprint');
    expect(validateBlueprint(raw,{maxSegmentPairTests:c.pairTests-1})).toHaveProperty('error.code','blueprint-limit');
    first.blueprint.data!.outline[0] = 0;
    first.blueprint.data!.outline[1] = 0;
    expect(estimateBlueprint(first.blueprint).operations[0].contour).not.toBe(c);
    expect(validateBlueprint({...raw,data:{outline:[...outline,1,0]}})).toHaveProperty('blueprint');
    expect(validateBlueprint({...raw,data:{outline:[...outline,2,0]}})).toHaveProperty('error.code','blueprint-limit');
  });
});
