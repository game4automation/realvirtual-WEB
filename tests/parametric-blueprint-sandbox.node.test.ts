// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { runGenerator } from '../src/core/engine/rv-parametric-generator';

// The same singlefile QuickJS module used by production and existing browser
// generator tests runs in Node too. Nothing replaces the generator or runtime.
const rules = `function generate(v) { return { blueprint: {version:1,
  parts:[{name:'Body',positionMm:[v.x,2,3]}],
  ops:[{op:'box',into:'Body',dimsMm:{x:10,y:20,z:30}}] } }; }`;
const limits = {deadlineMs:60_000};
describe('blueprint in the real QuickJS generator', () => {
  it('returns byte-identical validated plans for identical inputs', async () => {
    const a = await runGenerator(rules,{x:4},[],limits);
    const b = await runGenerator(rules,{x:4},[],limits);
    expect(a.ok).toBe(true); expect(b.ok).toBe(true);
    if (a.ok && b.ok) expect(JSON.stringify(a.plan)).toBe(JSON.stringify(b.plan));
  });
  it.each(['fetch','document','window','localStorage','sessionStorage','Math.random','Date'])('%s is unavailable and has no host effect', async capability => {
    const result = await runGenerator(rules.replace('return { blueprint:', `if (typeof ${capability} !== 'undefined') throw Error('host capability'); return { blueprint:`),{x:4},[],limits);
    expect(result.ok,JSON.stringify(result)).toBe(true);
    const attempt = await runGenerator(`function generate(){ ${capability}('unavailable'); return {}; }`,{},[],limits);
    expect(attempt).toMatchObject({ok:false,error:{code:'runtime-error'}});
  });
  it('refuses static and dynamic imports', async () => {
    for (const code of [`import x from 'https://invalid.example/module'; ${rules}`, `function generate(){ return import('https://invalid.example/module'); }`]) {
      const result = await runGenerator(code,{},[],limits);
      // QuickJS has no module loader/event loop. A Promise cannot supply a blueprint.
      if (result.ok) expect(result.plan.blueprint).toBeUndefined();
      else expect(result.error.code).toMatch(/syntax|runtime|invalid/);
    }
  });
  it('interrupts an endless generator at the deterministic budget', async () => {
    const result = await runGenerator('function generate(){while(true){}}',{},[],{...limits,maxInterruptTicks:3});
    expect(result).toMatchObject({ok:false,error:{code:'limit-ticks'}});
    expect(result.stats.interruptTicks).toBeGreaterThanOrEqual(3);
  });
});

