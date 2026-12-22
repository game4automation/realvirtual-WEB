// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Per-document demo notice (contract-files-models rule 8, amendment 2026-12-20): a document whose
// root Showcase carries HideDemoNotice sets the body class while it is open; every document change
// or unload removes it. The CSS lives in the notice's own style block in index.html
// (checked in demo-notice-css.node.test.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoNoticePlugin, HIDE_DEMO_NOTICE_CLASS, documentHidesDemoNotice } from '../src/features/demo-notice';
import { normalizeShowcase } from '../src/core/project/rv-showcase';
import rvOdt from '../schema/v1/rv-odt.json';

vi.mock('../src/core/hmi/scene/scene-store-ref', () => ({ getSceneStore: () => null }));

const root = (showcase?: unknown) => ({ userData: { realvirtual: showcase === undefined ? {} : { Showcase: showcase } } });
const hidden = () => document.body.classList.contains(HIDE_DEMO_NOTICE_CLASS);
afterEach(() => document.body.classList.remove(HIDE_DEMO_NOTICE_CLASS));

function harness(initial: unknown) {
  let current = initial;
  let openId = 1;
  const context = {
    get documentOpenId() { return openId; },
    documentRoot: () => current,
    whenDocumentOpened: () => Promise.resolve({ openId }),
  };
  const plugin = new DemoNoticePlugin();
  plugin.init({} as never, context as never);
  return {
    plugin,
    async open(next: unknown) { current = next; openId += 1; plugin.onModelCleared(); plugin.onModelLoaded(); await Promise.resolve(); await Promise.resolve(); },
  };
}

describe('Showcase.HideDemoNotice', () => {
  it('is a boolean schema property with default false', () => {
    const prop = (rvOdt as unknown as { $defs: Record<string, { properties: Record<string, { type: string; default: unknown }> }> })
      .$defs.Showcase.properties.HideDemoNotice;
    expect(prop.type).toBe('boolean');
    expect(prop.default).toBe(false);
  });

  it('normalizes only a true flag into the cache, refuses a non-boolean', () => {
    expect(normalizeShowcase({ Category: 'simulation-physics', HideDemoNotice: true })?.HideDemoNotice).toBe(true);
    expect(normalizeShowcase({ Category: 'simulation-physics', HideDemoNotice: false })).not.toHaveProperty('HideDemoNotice');
    expect(normalizeShowcase({ Category: 'simulation-physics' })).not.toHaveProperty('HideDemoNotice');
    expect(normalizeShowcase({ HideDemoNotice: 'yes' })).toBeNull();
  });

  it('reads only the document root, also with a numbered Showcase key', () => {
    expect(documentHidesDemoNotice(root({ HideDemoNotice: true }) as never)).toBe(true);
    expect(documentHidesDemoNotice({ userData: { realvirtual: { Showcase_1: { HideDemoNotice: true } } } } as never)).toBe(true);
    expect(documentHidesDemoNotice(root({ HideDemoNotice: false }) as never)).toBe(false);
    expect(documentHidesDemoNotice(root() as never)).toBe(false);
    expect(documentHidesDemoNotice(null)).toBe(false);
  });
});

describe('DemoNoticePlugin', () => {
  it('flag on: sets the class; document change to an unflagged document removes it', async () => {
    const h = harness(root({ HideDemoNotice: true }));
    h.plugin.onModelLoaded(); await Promise.resolve(); await Promise.resolve();
    expect(hidden()).toBe(true);
    await h.open(root({ Category: 'robotics' }));
    expect(hidden()).toBe(false);
    await h.open(root({ HideDemoNotice: true }));
    expect(hidden()).toBe(true);
    await h.open(root());
    expect(hidden()).toBe(false);
  });

  it('flag off: never sets the class', async () => {
    const h = harness(root({ HideDemoNotice: false }));
    h.plugin.onModelLoaded(); await Promise.resolve(); await Promise.resolve();
    expect(hidden()).toBe(false);
  });

  it('unload, deactivate and dispose remove the class', async () => {
    for (const teardown of ['onModelCleared', 'onDeactivate', 'dispose'] as const) {
      const h = harness(root({ HideDemoNotice: true }));
      h.plugin.onModelLoaded(); await Promise.resolve(); await Promise.resolve();
      expect(hidden()).toBe(true);
      h.plugin[teardown]();
      expect(hidden()).toBe(false);
    }
  });
});
