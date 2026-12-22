// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { decideStartModel, openNewEditorImport, resolveUnqualifiedDocLink, type StartModelInput } from '../src/boot/boot-start-model';
import type { BootContext } from '../src/boot/boot-context';
import { lookupDocProject } from '../src/core/project/rv-doc-project-lookup';

vi.mock('../src/core/project/rv-doc-project-lookup', async original => ({
  ...await original<typeof import('../src/core/project/rv-doc-project-lookup')>(),
  lookupDocProject: vi.fn(),
}));

it('stops ambiguous scene links before restore and qualifies a unique owner', async () => {
  const demo = { projectId: 'prj_sample', name: 'DemoRealvirtual' };
  const browser = { projectId: 'workspace-default', name: 'Browser project' };
  const scan = vi.mocked(lookupDocProject);
  const original = window.location.href;
  const resolve = async (search: string) => {
    const params = new URLSearchParams(search);
    const ctx = { runtime: { params: new URLSearchParams(search) } } as BootContext;
    await resolveUnqualifiedDocLink(ctx, params, false);
    return { params, ctx };
  };
  try {
    await resolve('?scene=doc_shared&project=prj_sample');
    expect(scan).not.toHaveBeenCalled();
    scan.mockResolvedValueOnce({ kind: 'ambiguous', projects: [demo, browser] });
    const stopped = await resolve('?scene=doc_shared');
    expect(stopped.ctx.projectLinkError).toMatchObject({ reason: 'document-ambiguous' });
    expect(String(stopped.ctx.projectLinkError)).toMatch(/DemoRealvirtual.*Browser project/);
    expect(stopped.params.has('project')).toBe(false);
    scan.mockResolvedValueOnce({ kind: 'unique', ...browser, unchecked: [] });
    const unique = await resolve('?scene=doc_shared&doc=new&mode=editor');
    const requestImport = vi.fn();
    await openNewEditorImport(unique.params, requestImport);
    expect(requestImport).not.toHaveBeenCalled();
    expect(scan).toHaveBeenLastCalledWith('doc_shared');
    expect(unique.params.get('project')).toBe(browser.projectId);
    expect(unique.ctx.runtime.params.get('project')).toBe(browser.projectId);
    expect(new URLSearchParams(window.location.search).get('project')).toBe(browser.projectId);
  } finally {
    window.history.replaceState(window.history.state, '', original);
    scan.mockReset();
  }
});

describe('pure start-model decisions', () => {
  it.each<[string, StartModelInput, Partial<ReturnType<typeof decideStartModel>>]>([
    ['URL model', { urlModel: '/url.glb', savedEntryUrl: '/saved.glb', resolvedConfigModel: '/default.glb' },
      { entry: 'project', modelToLoad: '/url.glb' }],
    ['resolved URL model', { urlModel: 'demo.glb', urlModelEntryUrl: '/demo/demo.glb' },
      { modelToLoad: '/demo/demo.glb' }],
    ['share beats Firebase', { urlGlb: 's:share', firebaseDemoName: 'demo' },
      { entry: 'project', openShare: true }],
    ['session stream reaches share boot', { urlGlb: `rvmu-stream:${'a'.repeat(64)}`, firebaseDemoName: 'demo' },
      { entry: 'project', openShare: true }],
    ['CONNECT embed suppresses routing', { connectEmbedEnabled: true, firebaseDemoName: 'demo', urlGlb: 's:share' },
      { entry: 'connect-embed', openShare: false, resumeSavedScene: false }],
    ['Firebase', { firebaseDemoName: 'demo' }, { entry: 'firebase' }],
    ['hosted served project suppresses saved-scene resume', { hostedStartApplies: true },
      { entry: 'project', resumeSavedScene: false }],
    ['saved scene/resume', { savedEntryUrl: '/saved.glb', resolvedConfigModel: '/default.glb' },
      { entry: 'project', resumeSavedScene: true, modelToLoad: '/saved.glb' }],
    ['already routed scene', { sceneRouted: true, urlGlb: 's:share' },
      { openShare: false, resumeSavedScene: false }],
    ['configured default', { resolvedConfigModel: '/default.glb' }, { modelToLoad: '/default.glb' }],
    ['catalog default', { firstModelUrl: '/first.glb' }, { finalUrl: '/first.glb' }],
    ['chosen model beats catalog default', { modelToLoad: '/chosen.glb', firstModelUrl: '/first.glb' },
      { finalUrl: '/chosen.glb' }],
    ['empty catalog', {}, { modelToLoad: null, finalUrl: null }],
  ])('%s', (_name, input, expected) => {
    const frozen = Object.freeze({ ...input });
    expect(decideStartModel(frozen)).toMatchObject(expected);
    expect(decideStartModel(frozen)).toEqual(decideStartModel(frozen));
    expect(frozen).toEqual(input);
  });
});
