// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { arcSteps, buildContour, closedCount, upFrames } from '../src/core/engine/rv-blueprint-contour';
import { DEFAULT_BLUEPRINT_LIMITS as limits, type BlueprintOp } from '../src/core/engine/rv-parametric-blueprint';

const { PI, tan, cos, sin, sqrt, abs, hypot } = Math;
const rect = [0,0,40,0,40,20,0,20], stadium = [0,1,0,1];
const shape = (x: number[], cornerRadiusMm = 0, b?: number[], maxSegments = 512) =>
  buildContour({ op:'shape',id:'s',outline:'x',cornerRadiusMm,...(b && {bulges:'b'}) },
    { x,...(b && { b }) },{ ...limits,maxSegments });
type Band = Partial<Extract<BlueprintOp,{op:'offset'}>>;
const band = (x: number[],b?: number[], options: Band = {},maxContourPoints = 2048) =>
  buildContour({ op:'offset',id:'s',path:'x',delta:2,...(b && {bulges:'b'}),...options },
    { x,...(b && { b }) },{ ...limits,maxContourPoints });
function area(s: ReturnType<typeof shape>, exact: number, polygon: number) {
  expect(abs(s.area-exact)).toBeLessThan(1e-7);
  expect(abs(s.polygon-polygon)).toBeLessThan(1e-7);
}
const loss = (r: number,t: number,n: number) => r*r*(t-n*sin(t/n))/2;
const half = (r: number) => loss(r,PI,arcSteps(r,PI,512));
it.each([-1,1])('samples signed bulges (%i) before reflection and bounds the sagitta', k => {
  const x = [-255,0,255,0,255,500*k,-255,500*k], b = [k,0,0,0];
  expect(() => shape(x,0,b,56)).toThrow(/maxSegments/);
  const { points,xy } = shape(x,0,b,57);
  expect(points).toBe(60);
  let count = 0, worst = 0;
  for (let i=0; i<points; i++) {
    const j = (i+1)%points;
    if (abs(xy[2*i+1]) > 256 || abs(xy[2*j+1]) > 256) continue;
    worst = Math.max(worst,255-hypot((xy[2*i]+xy[2*j])/2,(xy[2*i+1]+xy[2*j+1])/2));
    expect(xy[2*i+1]*k).toBeLessThanOrEqual(1e-9);
    count++;
  }
  expect(count).toBe(57);
  expect(worst).toBeCloseTo(.096821709,8);
  for (const r of [.05,.1]) expect(arcSteps(r,k*PI,512)).toBe(2);
  expect(arcSteps(.05,k*1.5*PI,512)).toBe(3);
  const unit = [0,0,1,0,1,1,0,1];
  expect(shape(unit,0,[k*9e-10,0,0,0]).points).toBe(4);
  expect(shape(unit,0,[k*1e-9,0,0,0]).points).toBe(5);
  expect(() => shape(rect,0,[Infinity,0,0,0])).toThrow();
  expect(() => shape([0,0,1e-8,0,1,1,0,1])).toThrow(/chord/);
  expect(() => arcSteps(1e20,PI,512)).toThrow(/maxSegments/);
});

it('combines cyclic setbacks, including reflex corners, without trimming arc endpoints', () => {
  area(shape(rect,2),800-4*(4-PI),796);
  area(shape(rect,2,[0,1,0,0]),800+50*PI-2*(4-PI),798+50*PI-half(10));
  area(shape([0,0,4,0,4,4,0,4],2),4*PI,12);
  area(shape([0,0,12,0,12,6,6,6,6,12,0,12],2),108-4*(4-PI),104);
  expect(() => shape([0,0,3,0,3,10,0,10],2)).toThrow(/combined trims/);
  expect(() => shape([10,0,0,0,10*cos(PI/18),10*sin(PI/18)],2)).toThrow(/combined trims/);
  expect(() => shape([0,0,10,0,10,3,0,3],2)).toThrow(/combined trims/);
});

it('treats sub-tolerance offset joins as tangent on both rails', () => {
  for (const joinType of ['round','square','miter'] as const) for (const z of [4e-9,-4e-9,1.5e-7]) {
    const s = band([0,0,20,0,40,z],undefined,{delta:2,joinType});
    expect(s.points).toBe(6);
    area(s,160,160);
  }
});

it('constructs finite line/arc joins, caps and both windings of a stadium', () => {
  area(band([0,0,40,0]),160,160);
  area(band([0,0,40,0],undefined,{endType:'round'}),160+4*PI,160+4*PI-2*half(2));
  const arcArea = 40*PI, polygon = arcArea-half(12)+half(8);
  for (const k of [-1,1]) {
    area(band([0,0,20,0],[k,0]),arcArea,polygon);
    area(band([0,0,20,0,20,20*k],[0,k,0]),80+arcArea,80+polygon);
    const exact = 80+arcArea+PI-(sqrt(140)+72*Math.asin(1/6)-20);
    const turn = PI-Math.asin(1/6);
    area(band([0,0,20,0,40,0],[0,k,0]),exact,exact-loss(12,turn,arcSteps(12,turn,512))+half(8)-loss(2,PI/2,3));
  }
  for (const s of [band(rect,stadium,{closed:true}),band([0,20,40,20,40,0,0,0],[0,-1,0,-1],{closed:true})]) {
    area(s,320+2*arcArea,320+2*polygon);
    expect(s.points).toBe(50);
    expect(s.holes.length).toBe(1);
    expect(s.xy.byteLength+s.holes.byteLength).toBe(804);
  }
  expect(() => band(rect,stadium,{closed:true},49)).toThrow(/maxContourPoints/);
});
it('limits miters above 120 degrees and rejects missing trims and overlaps', () => {
  const angle = [0,0,20,0,20,20];
  const square = 160-(2-2*tan(PI/8))**2/2;
  area(band(angle),156+PI,159);
  area(band(angle,undefined,{joinType:'square'}),square,square);
  area(band(angle,undefined,{joinType:'miter'}),160,160);
  area(band([0,0,20,0,10,10*sqrt(3)],undefined,{joinType:'miter'}),160,160);
  const sharp = [0,0,20,0,5,10];
  expect(band(sharp,undefined,{joinType:'miter'}).area).toBeCloseTo(144.836371,5);
  expect(band(sharp,undefined,{joinType:'miter'}).area).toBe(band(sharp,undefined,{joinType:'square'}).area);
  for (const delta of [10,11]) expect(() => band([0,0,20,0],[1,0],{ delta })).toThrow(/delta/);
  for (const path of [[0,0,20,20,0,20,20,0],[0,0,20,0,20,15,0,15,0,1],[0,0,1,0,1,1],[0,0,20,0,20,4,0,4]]) {
    expect(() => band(path)).toThrow(/vertex/);
  }
  expect(() => band(rect,stadium,{closed:true,endType:'butt'})).toThrow();
  expect(() => band(rect,stadium)).toThrow();
});
it('normalizes only terminal duplicates and their optional bulge', () => {
  for (const d of [1e-6,1.1e-6]) {
    const repeated = [...rect,-d,0];
    const n = d === 1e-6 ? 4 : 5;
    expect(closedCount(repeated,2,true)).toBe(n);
    expect(closedCount(repeated,2,false)).toBe(5);
    expect(shape(repeated).points).toBe(n);
    expect(upFrames([0,0,0,d,0,0,1,0,0],false,512)).toHaveLength(n-2);
    expect(upFrames([0,0,0,10,0,0,10,0,10,0,0,10,0,0,d],true,512)).toHaveLength(n);
  }
  expect(band([...rect,1e-6,0],[...stadium,42],{closed:true}).xy).toEqual(band(rect,stadium,{closed:true}).xy);
  // Just beyond the threshold, the fifth vertex and its outgoing edge survive.
  expect(band([...rect,-1.1e-6,0],[...stadium,0],{closed:true}).points).toBe(56);
  const hole = [2,2,2,4,4,4,4,2];
  const op = { op:'shape',id:'s',outline:'x',holes:['h'],holeBulges:['k'] } as const;
  const sample = (h: number[], k: number[]) => buildContour({...op,holes:['h'],holeBulges:['k']},{x:rect,h,k},limits);
  expect(sample([...hole,2,2],[0,0,0,0,2]).points).toBe(8);
  expect(sample([...hole,2,2],[0,0,0,0]).points).toBe(8);
  expect(sample([...hole,2,2-1e-6],[0,0,0,0,42]).points).toBe(8);
  expect(sample([...hole,2,2-1.1e-6],[0,0,0,0,0]).points).toBe(9);
  expect(() => sample([2,2,2,2,2,4,4,4,4,2],[0,0,0,0,0])).toThrow(/chord/);
});
it('checks tangency, overlap and containment across loops even far from the origin', () => {
  for (const shift of [0,1e6]) {
    const ring = (x: number) => [x,8,x+4,8,x+4,12,x,12].map(v => v+shift);
    const sample = (x: number) => buildContour({op:'shape',id:'s',outline:'o',holes:['h'],holeBulges:['b']},
      {o:rect.map(v => v+shift),h:ring(x),b:[0,1,0,1]},limits);
    for (const x of [2,2+5e-9,-10,35]) expect(() => sample(x)).toThrow();
    expect(sample(2+2e-7).points).toBeGreaterThan(8);
  }
});
it('charges before Z filtering and stops before comparison 262145', () => {
  const x = Array.from({length:2046},(_,i) => [i%2*10,i]).flat().concat(-1,2045,-1,0);
  const work = {tests:0};
  expect(() => buildContour({op:'shape',id:'s',outline:'x'},{x},limits,work)).toThrow(/maxSegmentPairTests/);
  expect(work.tests).toBe(262144);
});
