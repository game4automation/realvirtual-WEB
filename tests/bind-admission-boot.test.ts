// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { bindFixture, settleEditor } from './helpers/bind-admission-fixture';
import { setReceiverRestrictions } from '../src/core/share/rv-receiver-restrictions';
import { applyStartModel } from '../src/boot/boot-start-model';
import type { BootContext } from '../src/boot/boot-context';
// Rendering the entire application is outside this boot-mode test. ModeManager,
// feature loader, scene admission, and the private lifecycle remain real.
const hmi = vi.hoisted(() => ({ initHMI: () => {} }));
vi.mock('@rv-private/custom/hmi-entry', () => hmi);
const boot = bindFixture();
describe('plan-2650 9.8/9.12: the production boot forwards admission context', { timeout: 120_000 }, () => {
  it.each(['restore', 'resume', 'locked', 'url'] as const)('%s source after feature delivery', async source => {
    const w = await boot(); setReceiverRestrictions({ edit: true, export: false });
    let release!: () => void, loading!: () => void;
    const atLoad = new Promise<void>(r => { loading = r; });
    const delivery = new Promise<void>(r => { release = r; });
    w.viewer.features.define({ id: 'asset-editor', label: 'Editor', origin: 'commercial', activation: ['mode:editor'],
      load: async () => { loading(); await delivery; return import('@rv-private/features/asset-editor.body'); } });
    const commits: string[] = [];
    w.viewer.on('mode-changed', e => { commits.push(e.to); });
    const bind = vi.spyOn(w.store, 'beginProjectionHandover');
    const locked = source === 'locked' ? w.viewer.modes.lock('editor', { source: 'deployment' }) : undefined;
    if (source === 'restore') localStorage.setItem('rv-active-mode', 'editor');
    const params = new URLSearchParams(source === 'url' ? 'mode=editor' : '');
    // Controlled external model delivery selects the existing lightweight
    // Firebase branch. It leaves the already-loaded real fixture on screen;
    // all workspace-mode code below that branch runs unchanged.
    const ctx = { viewer: w.viewer, sceneStore: w.store, connectEmbedEnabled: false,
      firebaseDemoName: 'fixture2650', urlGlb: null, shareBootParams: params,
      resumeBootMode: source === 'resume' ? 'editor' : null,
      hostedStartMode: null, publishedBootMode: null,
      loadModel: async () => ({ ok: true }),
      runtime: { params, hideLoadingOverlay: () => {}, showLoadingError: () => {} },
    } as unknown as BootContext;
    const booting = applyStartModel(ctx);
    await atLoad; release(); await booting;
    if (source === 'locked') expect(await locked).toBe(true);
    await settleEditor(w);
    if (source === 'url') expect(commits).not.toContain('editor');
    else expect(commits, 'system restoration preserves workspace semantics').toContain('editor');
    expect(bind, 'workspace restoration never authorizes a bind').not.toHaveBeenCalled();
    expect(w.store.projectionSuspended).toBe(false);
    if (source === 'locked') {
      expect(w.viewer.modes.lockedMode).toBe('editor');
      expect(w.viewer.modes.activeMode).toBe('editor');
    }
  });
});
