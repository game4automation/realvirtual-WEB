// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The AI window's on-demand parts stay on demand (plan-2479, tier-boundary rule 7): the eagerly
 * loaded store and plugin must never value-import the status line or the attachment parts, which
 * belong to the lazy panel chunk, nor the queue UI or the follow-up client (plan-2479 2.3b). The pure
 * activity reducer is allowed to be eager.
 */

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const PRIVATE = resolve(__dirname, '../../realvirtual-WebViewer-Private~');
const DIR = resolve(PRIVATE, 'src/plugins/ai-prompt');
const HAS_PRIVATE = existsSync(DIR);

/** Module specifiers of value imports and re-exports (type-only imports are erased and allowed). */
function valueImports(file: string): string[] {
  const text = readFileSync(resolve(DIR, file), 'utf8');
  const out: string[] = [];
  const re = /^\s*(import|export)\s+(type\s+)?([^;]*?)\s*from\s*['"]([^'"]+)['"]/gms;
  for (const m of text.matchAll(re)) if (!m[2]) out.push(m[4]!);
  for (const m of text.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm)) out.push(m[1]!);
  return out;
}

const LAZY_ONLY = ['AiPromptStatusLine', 'ai-prompt-attachments', 'AiPromptAttachmentTray', 'AiPromptQueue', 'ai-prompt-message',
  // plan-2499: the setup card and the public checklist modules it pulls in load on demand only.
  'AiSetupCard', 'AiSetupChecklist', 'ai-setup-model', 'ai-setup-client',
  // plan-2499 Phase 2: the Enable AI controller is lazy too.
  'ai-setup-controller', 'ai-project-mcp-json', 'AiProjectMcpAction',
  // plan-2500: the open AI descriptors are a lazy module; the private plugin reaches them by import() only.
  'ai-command-descriptors'];

describe.skipIf(!HAS_PRIVATE)('AI prompt lazy boundary', () => {
  // plan-2499: commands and health are eager too (the plugin imports them); the setup modules on LAZY_ONLY
  // (AiSetupCard and the public ai-setup-model / ai-setup-client / AiSetupChecklist) reach them only by import().
  for (const eager of ['ai-prompt-store.ts', 'ai-prompt-plugin.tsx', 'ai-prompt-title.ts', 'ai-prompt-activity.ts',
    'ai-prompt-commands.ts', 'ai-prompt-health.ts']) {
    it(`${eager} has no value import of a lazy-only module`, () => {
      const specs = valueImports(eager);
      for (const name of LAZY_ONLY) {
        expect(specs.filter((spec) => spec.includes(name)), `${eager} imports ${name}`).toEqual([]);
      }
    });
  }

  it('reaches the panel only through the dynamic import in the plugin', () => {
    const plugin = readFileSync(resolve(DIR, 'ai-prompt-plugin.tsx'), 'utf8');
    expect(plugin).toMatch(/lazy\(\(\) => import\('\.\/AiPromptPanel'\)/);
  });

  it('the refusal texts of ai.prompt load through import() only (plan-2499)', () => {
    const commands = readFileSync(resolve(DIR, 'ai-prompt-commands.ts'), 'utf8');
    expect(commands).toMatch(/await import\('[^']*\/core\/hmi\/ai-setup-model'\)/);
  });

  it('reaches the setup card only through the dynamic import in the lazy panel (plan-2499)', () => {
    const importers = readdirSync(DIR)
      .filter((file) => /\.tsx?$/.test(file) && !file.startsWith('AiSetupCard'))
      .filter((file) => valueImports(file).some((spec) => spec.includes('AiSetupCard')));
    expect(importers).toEqual([]);
    const panel = readFileSync(resolve(DIR, 'AiPromptPanel.tsx'), 'utf8');
    expect(panel).toMatch(/lazy\(\(\) => import\('\.\/AiSetupCard'\)/);
  });

  it('the status line is imported by the lazy panel and by no other module', () => {
    const importers = readdirSync(DIR)
      .filter((file) => /\.tsx?$/.test(file) && file !== 'AiPromptStatusLine.tsx')
      .filter((file) => valueImports(file).some((spec) => spec.includes('AiPromptStatusLine')));
    expect(importers).toEqual(['AiPromptPanel.tsx']);
  });

  it('the attachment intake and tray are imported by the lazy panel and the tray only', () => {
    const importers = (name: string, own: string) => readdirSync(DIR)
      .filter((file) => /.tsx?$/.test(file) && !file.startsWith(own))
      .filter((file) => valueImports(file).some((spec) => spec.includes(name)));
    expect(importers('ai-prompt-attachments', 'ai-prompt-attachments').sort())
      .toEqual(['AiPromptAttachmentTray.tsx', 'AiPromptPanel.tsx']);
    expect(importers('AiPromptAttachmentTray', 'AiPromptAttachmentTray')).toEqual(['AiPromptPanel.tsx']);
  });

  it('the queue UI is imported by the lazy panel only; the follow-up client only on demand by the store', () => {
    const importers = (name: string, own: string) => readdirSync(DIR)
      .filter((file) => /\.tsx?$/.test(file) && !file.startsWith(own))
      .filter((file) => valueImports(file).some((spec) => spec.includes(name)));
    expect(importers('AiPromptQueue', 'AiPromptQueue')).toEqual(['AiPromptPanel.tsx']);
    expect(importers('ai-prompt-message', 'ai-prompt-message')).toEqual([]);
    const store = readFileSync(resolve(DIR, 'ai-prompt-store.ts'), 'utf8');
    expect(store).toMatch(/await import\('\.\/ai-prompt-message'\)/);
  });

  it('the store holds attachments as plain data: no image processing API in its source', () => {
    const store = readFileSync(resolve(DIR, 'ai-prompt-store.ts'), 'utf8');
    expect(store).not.toMatch(/createImageBitmap|OffscreenCanvas|createElement('canvas')/);
  });

  it('the activity reducer has no value import at all', () => {
    expect(valueImports('ai-prompt-activity.ts')).toEqual([]);
  });
});
