// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ROOT = resolve(__dirname, '..');
const EMBED_DIR = resolve(ROOT, 'src/embed');

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (/\.(?:ts|tsx|js|jsx|mjs|mts)$/.test(entry.name)) files.push(path);
  }
  return files;
}

function importSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const staticImport = /\b(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/g;
  const dynamicImport = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of source.matchAll(staticImport)) specifiers.push(match[1]);
  for (const match of source.matchAll(dynamicImport)) specifiers.push(match[1]);
  return specifiers;
}

function forbiddenReason(specifier: string): string | null {
  if (/^(?:react|react-dom)(?:\/|$)/.test(specifier)) return 'React';
  if (/^@mui(?:\/|$)/.test(specifier)) return 'MUI';
  if (/^monaco-editor(?:\/|$)/.test(specifier)) return 'Monaco';
  if (/^three\/(?:webgpu|tsl)(?:\/|$)/.test(specifier)) return 'Three WebGPU/TSL';
  if (/^stats-gl(?:\/|$)/.test(specifier)) return 'stats-gl';
  if (/^@rv-private(?:\/|$)/.test(specifier)) return '@rv-private';
  if (/(?:^|\/)interfaces(?:\/|$)/i.test(specifier)) return 'industrial interfaces';
  if (/(?:websocket|mqtt|ctrlx)/i.test(specifier)) return 'industrial interfaces';
  if (/(?:occt|cadlink|cad-link)/i.test(specifier)) return 'OCCT/CADLink';
  if (/(?:^|\/)rv-viewer(?:\.[cm]?[jt]s)?$/i.test(specifier)) return 'RVViewer';
  if (/(?:^|\/)rv-plugin(?:\.[cm]?[jt]s)?$/i.test(specifier)) return 'RVPlugin';
  return null;
}

describe('rv-embed import boundary', () => {
  it('reaches contact shadows only through the contactShadow branch dynamic import', () => {
    const viewer = readFileSync(join(EMBED_DIR, 'rv-embed-viewer.ts'), 'utf8');
    const loader = readFileSync(join(EMBED_DIR, 'rv-embed-look-imports.ts'), 'utf8');
    expect(viewer).toMatch(/if \(opts\.contactShadow\)\s*\{[\s\S]*?this\.finishStudioShadow\(/);
    expect(viewer).toMatch(/if \(opts\.contactShadow\)\s*\{[^}]*const shadowModule = importEmbedContactShadow\(\)/);
    expect(loader).toMatch(/export function importEmbedContactShadow\(\)\s*\{\s*return import\('\.\/rv-embed-contact-shadow'\);\s*\}/);
    expect([...viewer.matchAll(/\bimportEmbedContactShadow\(/g)]).toHaveLength(1);
    expect([...viewer.matchAll(/this\.finishStudioShadow\(/g)]).toHaveLength(1);
    const dynamicOwners: string[] = [];
    const importCallers: string[] = [];
    for (const file of sourceFiles(EMBED_DIR)) {
      const runtime = readFileSync(file, 'utf8').replace(/import\s+type\s+[\s\S]*?;/g, '');
      expect(runtime, file).not.toMatch(/(?:from\s*|export\s*\*\s*from\s*|import\s*)['"][^'"]*rv-embed-contact-shadow[^'"]*['"]/);
      if (/\bimport\(\s*['"][^'"]*rv-embed-contact-shadow['"]\s*\)/.test(runtime)) dynamicOwners.push(file);
      if (/\bimportEmbedContactShadow\(/.test(runtime)) importCallers.push(file);
    }
    expect(dynamicOwners).toEqual([join(EMBED_DIR, 'rv-embed-look-imports.ts')]);
    expect(importCallers.sort()).toEqual([
      join(EMBED_DIR, 'rv-embed-look-imports.ts'), join(EMBED_DIR, 'rv-embed-viewer.ts'),
    ].sort());
  });

  it('uses the same .mjs hide implementation from the embed and capture script', () => {
    const wrapper = readFileSync(join(EMBED_DIR, 'rv-embed-glb-hide.ts'), 'utf8');
    const script = readFileSync(join(ROOT, 'scripts/hero-prepare-glb.mjs'), 'utf8');
    expect(wrapper).toContain("export { applyHideToGlb } from './rv-embed-glb-hide-core.mjs'");
    expect(script).toContain("import { applyHideToGlb } from '../src/embed/rv-embed-glb-hide-core.mjs'");
    expect(wrapper).not.toContain('new DataView');
    expect(script).not.toContain('new DataView');
  });

  it('reaches the HDR loader only through the viewer dynamic import', () => {
    const viewer = readFileSync(join(EMBED_DIR, 'rv-embed-viewer.ts'), 'utf8');
    expect(viewer).toContain("await import('./rv-embed-environment')");
    for (const file of sourceFiles(EMBED_DIR)) {
      if (file.endsWith('rv-embed-environment.ts')) continue;
      // Type-only references disappear at build time and keep the boundary intact.
      const runtime = readFileSync(file, 'utf8').replace(/import\s+type\s+[\s\S]*?;/g, '');
      expect(runtime).not.toMatch(/from\s+['"][^'"]*(?:HDRLoader|RGBELoader|rv-embed-environment)[^'"]*['"]/);
    }
  });

  it('contains no forbidden runtime or type imports', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(EMBED_DIR)) {
      const source = readFileSync(file, 'utf8');
      for (const specifier of importSpecifiers(source)) {
        const reason = forbiddenReason(specifier);
        if (reason) {
          offenders.push(`${relative(ROOT, file).replace(/\\/g, '/')}: ${specifier} (${reason})`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
