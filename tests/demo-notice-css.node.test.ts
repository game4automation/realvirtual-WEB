// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Per-document demo notice (contract-files-models rule 8, amendment 2026-12-20): the CSS that hides
// #rv-demo-notice under the body class lives in the notice's own style block, so every non-demo
// build drops it together with the notice. The plugin is tested in demo-notice.test.ts.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agplAttributionPlugin, agplAttributionEnabled, stripDemoNotice } from '../scripts/lib/rv-agpl-attribution.mjs';

const html = readFileSync(resolve(__dirname, '..', 'index.html'), 'utf8');

describe('index.html: per-document demo notice', () => {
  it('hides #rv-demo-notice under the body class', () => {
    expect(html).toMatch(/body\.rv-hide-demo-notice #rv-demo-notice \{\s*display: none;\s*\}/);
  });
  it('the rule sits in the notice style block: the strip removes it, the demo build keeps it', () => {
    expect(stripDemoNotice(html)).not.toContain('rv-hide-demo-notice');
    const demo = agplAttributionPlugin(agplAttributionEnabled({ hasPrivate: true }), { demoNotice: true }).transformIndexHtml(html);
    expect(demo).toContain('body.rv-hide-demo-notice #rv-demo-notice');
  });
  it('the AGPL watermark is not affected by the class', () => {
    expect(html).not.toMatch(/rv-hide-demo-notice[^{]*#rv-watermark/);
  });
});
