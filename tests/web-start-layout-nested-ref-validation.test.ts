// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it } from 'vitest';
import { startLayoutFixture } from './helpers/start-layout-fixture';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { McpMacroTools } from '../src/plugins/mcp-bridge/rv-mcp-macro-tools';
import { macroBookOf, macroJobs, macroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';

const args = { path: 'Cell/Layout', type: 'WebStartLayout', props: JSON.stringify({ Panels: [{ Target: 'some/path' }] }) };
afterEach(() => { setActiveAssetContext(null); macroJobs._resetForTest(); macroRecorder._resetForTest(); });

describe('nested reference validation before writes', () => {
  it('refuses an inspector commit and the document writer without changing extras or history', async () => {
    const { doc, owner } = await startLayoutFixture();
    try {
      const before = structuredClone(owner.userData.realvirtual);
      const overlay = new RvExtrasEditorPlugin();
      expect(overlay.updateOverlayField(args.path, args.type, 'Panels', [{ Target: 'some/path' }])).toBe(false);
      await expect(doc.setFieldAwaited(args.path, args.type, 'Panels', [{ Target: 'some/path' }], [])).rejects.toThrow(/ComponentReference/);
      expect(owner.userData.realvirtual).toEqual(before);
      expect(doc.ops).toHaveLength(0);
    } finally { doc.dispose(); }
  });

  it('refuses component.setFields from UI and MCP and during real macro replay', async () => {
    const { viewer, doc, owner } = await startLayoutFixture();
    try {
      ensureComponentCommandsRegistered();
      setActiveAssetContext({ viewer, doc });
      const before = structuredClone(owner.userData.realvirtual);
      for (const origin of ['ui', 'mcp'] as const) {
        const result = await commandRegistry.execute('component.setFields', args, { viewer, origin });
        expect(JSON.stringify(result)).toContain('ComponentReference');
        expect(owner.userData.realvirtual).toEqual(before);
        expect(doc.ops).toHaveLength(0);
      }
      macroBookOf(doc.document).macros.set('invalid-nested-ref', {
        $schema: 'rv-macro/1', name: 'invalid-nested-ref', document: { name: doc.name },
        steps: [{ kind: 'command', command: 'component.setFields', args,
          note: { author: 'agent' }, result: { status: 'ok' }, at: '' }],
      });
      const tools = new McpMacroTools(() => viewer);
      const started = JSON.parse(await tools.webMacroReplay('invalid-nested-ref'));
      expect(started.jobId).toBeTruthy();
      let status;
      for (let i = 0; i < 200; i++) {
        status = JSON.parse(await tools.webMacroStatus(started.jobId));
        if (status.state !== 'running') break;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      expect(status.state).not.toBe('running');
      // A refused step applies nothing: the macro reports it as a no-op.
      expect(JSON.stringify(status.report)).toContain('"status":"noop"');
      expect(owner.userData.realvirtual).toEqual(before);
      expect(doc.ops).toHaveLength(0);
    } finally { doc.dispose(); }
  });
});
