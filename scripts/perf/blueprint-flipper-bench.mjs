// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Developer-only full pipeline benchmark, run from WEB with the sibling Private checkout.
import { readFileSync, realpathSync } from 'node:fs';
import { cpus } from 'node:os';
import { resolve } from 'node:path';
import { Group, REVISION } from 'three';
import { createServer, normalizePath } from 'vite';
import { releasedGateIds } from '../lib/rv-release-gates.mjs';

const root = realpathSync.native(new URL('../..',import.meta.url));
const json = path => JSON.parse(readFileSync(resolve(root,path),'utf8'));
const gates = json('release-gates.json');
const fixture = json('tests/fixtures/blueprint-flipper.json');
const privateRoot = resolve(root,'../realvirtual-WebViewer-Private~/src');
// Use the same SSR module graph for the host and provider. No HTTP listener,
// generated files, test runner or disk cache writes from the generation loop.
const server = await createServer({
  root, configFile:false, appType:'custom', server:{middlewareMode:true,hmr:false,watch:null},
  optimizeDeps:{noDiscovery:true,include:[]},
  resolve:{alias:{'@rv':resolve(root,'src'),'@rv-private':privateRoot},dedupe:['three']},
  define:{__RV_RELEASED_GATES__:JSON.stringify(releasedGateIds(gates,'dev')),
    __RV_KNOWN_GATES__:JSON.stringify(Object.keys(gates.gates))},
});
try {
  const load = path => server.ssrLoadModule('/src/core/'+path+'.ts');
  const { buildVariant, resolveFamilyInputs } = await load('engine/rv-parametric-family');
  const { getCadGlb } = await load('import/rv-cad-glb-cache');
  const { setNodeId } = await load('engine/rv-node-id');
  const { registerBlueprintExecutorImplementation } = await server.ssrLoadModule(
    '/@fs/'+normalizePath(resolve(privateRoot,'geometry/rv-blueprint-executor.ts')));
  registerBlueprintExecutorImplementation();
  const family = new Group();
  family.name = 'Flipper';
  family.userData.realvirtual = { ParametricComponent:{
    ApiVersion:1, Runtime:'Sandbox', Params:[], Values:{},
    Code:'function generate(){return {blueprint:'+JSON.stringify(fixture)+'}}',
  }};
  setNodeId(family,'benchmark-flipper');
  const ms = [];
  for (let i=-5; i<20; i++) {
    const start = performance.now();
    const inputs = await resolveFamilyInputs(family,{},true,false);
    if (await getCadGlb(inputs.inputHash,'param-v2','parametric')) throw Error('Expected empty variant cache');
    const result = await buildVariant(family);
    const elapsed = performance.now()-start;
    if (!result.ok) throw Error(result.error.code+' '+result.error.message);
    try {
      if (result.inputs.inputHash !== inputs.inputHash || result.assemblyStats.vertices !== 4044 ||
          fixture.parts.some(p => !result.root.getObjectByName(p.name))) throw Error('Unexpected assembly or cache key');
      if (i >= 0) ms.push(elapsed);
    } finally { result.dispose(); }
  }
  ms.sort((a,b) => a-b);
  console.log({node:process.version,platform:process.platform,arch:process.arch,cpu:cpus()[0].model,
    three:REVISION,warmups:5,runs:ms.length,p50:ms[9],p95:ms[18],ms});
  if (ms[18] >= 50) process.exitCode = 1;
} finally {
  await server.close();
}
