// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Shared source tree for plan-2656's graph, report and measuring-tool parity fixtures. */
export const EAGER_METRIC_FIXTURE: Record<string, string> = {
  'src/main.ts': [
    'import "./core/behaviors";',
    'import "./engine.mjs";',
    'import "some-package";',
    'import type { OnlyType } from "./missing-type";',
    'const lazy = () => import("./dynamic");',
    'const plain = import.meta.glob("./plain/*.tsx", { eager: true });',
    'const absent = import.meta.glob("./lazy/*.ts");',
    'const disabled = import.meta.glob("./disabled/*.ts", { eager: false });',
    'const computed = import.meta.glob(pattern, { eager: true });',
    'const fake = "import.meta.glob(\'./fake/*.ts\', { eager: true })";',
  ].join('\n') + '\n',
  'src/core/behaviors.ts': [
    'export function registerAllBehaviors() {',
    '  const modules = (import.meta as unknown as {',
    '    glob: (pattern: string, opts: { eager: true; import: string }) => Record<string, unknown>;',
    "  }).glob('../behaviors/*.ts', { eager: true, import: 'default' });",
    '  return modules;',
    '}',
  ].join('\n') + '\n',
  'src/engine.mjs': 'import "./engine-tail.mjs";\nexport const engine = "Grüße 😀";/* removed */\r\n',
  'src/engine-tail.mjs': 'import "./engine-leaf";\nexport const tail = true;\n',
  'src/engine-leaf.ts': 'export const leaf = 1;\n',
  'src/behaviors/Conveyor.ts': 'import "./_shared/helper";\nexport default {};\n',
  'src/behaviors/_shared/helper.ts': 'import "../../core/behaviors";\nexport const shared = true;\n',
  'src/plain/Panel.tsx': 'export const panel = <div>/* text kept */</div>;\n',
  'src/lazy/Lazy.ts': 'export const lazy = 1;\n',
  'src/disabled/Disabled.ts': 'export const disabled = 1;\n',
  'src/dynamic.ts': 'export const dynamic = 1;\n',
  'src/fake/Fake.ts': 'export const fake = 1;\n',
};

export const PIN_FIXTURE_PATHS = ['src/core/behaviors.ts', 'src/main.ts'];
export const FULL_FIXTURE_PATHS = [
  ...PIN_FIXTURE_PATHS, 'src/engine.mjs', 'src/engine-tail.mjs', 'src/engine-leaf.ts',
  'src/behaviors/Conveyor.ts', 'src/behaviors/_shared/helper.ts', 'src/plain/Panel.tsx',
].sort();
