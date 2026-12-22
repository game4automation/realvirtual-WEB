// plan-2491 (multi delta line, lazy loading): what the delta sorting line added to the WEB core stays OUT of the startup graph.
// Contracts: plugins 9 (a feature / component body loads on demand, only the registration stub is eager), component-model (the schema stays eager, behaviour is not),
// tier-boundary 7 (no value import of a lazy body from an eager file). Pattern: bundle-eager-imports.node.test.ts.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { eagerGraphPaths, norm, REPO_ROOT as ROOT } from './helpers/static-import-graph';

const eager = new Set(eagerGraphPaths(resolve(ROOT, 'src/main.ts')).map(p => p.slice(norm(ROOT).length + 1)));
const text = (f: string) => readFileSync(resolve(ROOT, f), 'utf8');

describe('delta sorting line: lazy pieces stay out of the eager graph', () => {
  it('Sink.Dissolve (the retirer of consumed MUs), the StateStatistics marker body and its feature body are behind import()', () => {
    for (const f of ['src/core/engine/rv-mu-retire.ts', 'src/core/engine/rv-state-statistics-marker.ts', 'src/features/state-statistics.body.ts']) {
      expect(eager.has(f), f).toBe(false);
    }
  });
  it('the Sink keeps no dissolve logic: promotion of an instanced MU and the fade bookkeeping live in the lazy rv-mu-retire module', () => {
    expect(text('src/core/engine/rv-sink.ts')).not.toMatch(/promoteInstancedMU|_prepareDissolve/);
    expect(text('src/core/engine/rv-mu-retire.ts')).toMatch(/promoteInstancedMU/);
  });
});
