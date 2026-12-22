// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export function collectMainBootSources(main: string, modules: Record<string, string>) {
  const files: Record<string, string> = { 'src/main.ts': main };
  for (const [path, text] of Object.entries(modules)) files[`src/boot/${path.split('/').pop()}`] = text;
  const phase = (name: string) => files[`src/boot/${name}.ts`];
  const start = phase('boot-start-model');
  const applyAt = start.indexOf('export async function applyStartModel(');
  const initAt = main.indexOf('async function init()');
  const text = [main.slice(0, initAt), phase('boot-viewer'), phase('boot-core-plugins'),
    main.slice(initAt), start.slice(0, applyAt), phase('boot-document-link'), phase('boot-load-model'), start.slice(applyAt), phase('boot-dev')].join('\n');
  return { main, files, text };
}

export type MainBootSources = ReturnType<typeof collectMainBootSources>;

export const BOOT_ABSENCE_RULES = {
  watermark: [/getElementById\('rv-watermark'\);\s*\n\s*if \(wm\) wm\.style\.display/, "const wm = document.getElementById('rv-watermark');\nif (wm) wm.style.display = 'none';"],
  planner: [/\bimport\s+(?!type\b)(?:[^;]*\bfrom\s*)?['"]\.{1,2}\/plugins\/layout-planner['"]/, "import { LayoutPlannerPlugin } from '../plugins/layout-planner';"],
  gallery: [/^\s*(?:import|export)\s[^;]*dev\/(?:InspectorGallery|mount-inspector-gallery)/m, "import { InspectorGallery } from '../core/hmi/dev/InspectorGallery';"],
  terms: [/^import[^\n]*from ['"][^'"]*terms-gate['"]/m, "import { requireTermsConsent } from '../core/hmi/terms-gate';"],
  storage: [/\b(?:localStorage|sessionStorage)\s*\.\s*(?:getItem|setItem|removeItem|clear|key)\b/, "localStorage.getItem('boot-control');"],
  publishedScenes: [/availablePublishedScenes|discoverPublishedScenes|scenes\/index\.json/, 'const availablePublishedScenes = [];'],
  publicModelGlob: [/import\.meta\.glob\(['"]\/public\/models\//, "const models = import.meta.glob('/public/models/*.glb');"],
  legacyRenderer: [/const useWebGPU/, 'const useWebGPU = true;'],
} satisfies Record<string, readonly [RegExp, string]>;

export function mainBootAbsenceViolations(sources: MainBootSources, rule: keyof typeof BOOT_ABSENCE_RULES): string[] {
  const [pattern] = BOOT_ABSENCE_RULES[rule];
  return Object.entries(sources.files).filter(([, text]) => pattern.test(text
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''))).map(([file]) => file);
}

export function mainBootOrderProblems(sources: MainBootSources, anchors: readonly (readonly [string, string])[] = []): string[] {
  const calls = ['if (!await bootViewer(ctx)) return;', 'await bootCorePlugins(ctx);',
    'await registerPrivatePlugins(viewer);', "await loadCustomerExtensions(viewer, () => import('@rv-ext'));",
    'viewer.resolvePendingRenderMode();', 'await smoothMotionRegistry.whenReady();',
    'await bootStartModelCatalog(ctx);', 'await bootLoadModel(ctx);', 'await applyStartModel(ctx);', 'await bootDev(ctx);'];
  const init = sources.main.slice(sources.main.indexOf('async function init()'));
  const problems: string[] = [];
  let previous = -1;
  for (const call of calls) {
    const at = init.indexOf(call);
    if (at <= previous) problems.push(`missing or reordered main boot call: ${call}`);
    previous = at;
  }
  for (const [path, anchor] of anchors) {
    if (!sources.files[path]?.includes(anchor)) problems.push(`${path}: missing ${anchor}`);
  }
  return problems;
}
