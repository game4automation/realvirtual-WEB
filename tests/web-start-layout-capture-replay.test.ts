// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it, vi } from 'vitest';
import { McpMacroTools } from '../src/plugins/mcp-bridge/rv-mcp-macro-tools';
import { macroBookOf, macroJobs, macroRecorder, type MacroJob } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { startLayoutFixture } from './helpers/start-layout-fixture';
import { captureWebStartLayout } from '../src/core/engine/rv-web-start-layout-capture';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { useDesktopViewport } from './helpers/compact-viewport';
useDesktopViewport();

it('replays a frozen captured property set after the live session changes', async () => {
  const { viewer, doc, owner } = await startLayoutFixture();
  Object.assign(viewer, { currentModelRoot: owner }); setActiveAssetContext({ viewer, doc });
  let cameraX = 1000;
  const offCamera = commandRegistry.register({ id: 'camera.getPose', label: 'Camera pose', readOnly: true, scope: 'none', available: true, unavailableReason: '', argsSchema: {},
    impl: async () => ({ enabled: () => true, run: () => ({ position: [cameraX, 2000, 3000], target: [0, 0, 0], projection: 'perspective', fov: 60 }) }) });
  let resolveFinished!: (job: MacroJob) => void;
  const finished = new Promise<MacroJob>((resolve) => { resolveFinished = resolve; });
  const originalFinish = macroJobs.finish.bind(macroJobs);
  const finishSpy = vi.spyOn(macroJobs, 'finish').mockImplementation((job, state, abortReason) => {
    originalFinish(job, state, abortReason);
    resolveFinished(job);
  });
  try {
    const props = await captureWebStartLayout({ viewer, context: { viewer, origin: 'ui' } as import('../src/core/hmi/rv-command-registry').CommandContext, parts: ['mode', 'camera'] });
    expect(Object.isFrozen(props)).toBe(true);
    const args = { path: 'Cell/Layout', type: 'WebStartLayout', props: JSON.stringify(props) };
    cameraX = 9000;
    Object.assign(viewer.modes, { activeMode: 'editor' });
    ensureComponentCommandsRegistered();
    const before = structuredClone(owner.userData.realvirtual.WebStartLayout);
    macroBookOf(doc.document).macros.set('captured-layout', {
      $schema: 'rv-macro/1', name: 'captured-layout', document: { name: doc.name },
      steps: [{ kind: 'command', command: 'component.setFields', args, note: { author: 'agent' }, result: { status: 'ok' }, at: '' }],
    });
    const tools = new McpMacroTools(() => viewer);
    const started = JSON.parse(await tools.webMacroReplay('captured-layout'));
    expect(started.jobId).toBeTruthy();
    // Wait for the replay job's finish event.
    const finishedJob = await finished;
    expect(finishedJob.id).toBe(started.jobId);
    const status = JSON.parse(await tools.webMacroStatus(started.jobId));
    expect(status.state).not.toBe('running');
    expect(owner.userData.realvirtual.WebStartLayout.CameraPosition.x).toBe(1000);
    expect(owner.userData.realvirtual.WebStartLayout.Mode).toBe('hmi');
    const after = structuredClone(owner.userData.realvirtual.WebStartLayout);
    await doc.undo(); expect(owner.userData.realvirtual.WebStartLayout).toEqual(before);
    await doc.redo(); expect(owner.userData.realvirtual.WebStartLayout).toEqual(after);
  } finally { finishSpy.mockRestore(); offCamera(); macroJobs._resetForTest(); macroRecorder._resetForTest(); setActiveAssetContext(null); doc.dispose(); }
});
