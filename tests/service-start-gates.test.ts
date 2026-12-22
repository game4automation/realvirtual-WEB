// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { viewerService } from '../src/core/hmi/usage-gate';
import { requestProjectCodeConsent, setProjectCodeConsent, projectCodeConsent, _resetProjectCodeConsentForTests } from '../src/core/project/rv-project-code-consent';
import { loadRuntimeScript } from '../src/core/rv-script-runtime-loader';
import { ModelPluginManager } from '../src/core/rv-model-plugin-manager';
import { getPluginBindingState, resetPluginBindingStateForTests } from '../src/core/rv-plugin-binding-state';
import { requireAnalyticsConsent } from '../src/core/hmi/consent-gate';
import { hasAnalyticsConsent, resetAnalyticsConsent, resetAnalyticsSessionDecline } from '../src/core/consent-store';
import { getAppConfig, setAppConfig } from '../src/core/rv-app-config';
import type { RVViewer } from '../src/core/rv-viewer';

const request = { projectId: 'p', projectName: 'Plant', scriptRef: 'plugins/index.ts' };
const initialConfig = getAppConfig();
beforeEach(() => {
  Object.assign(viewerService, { sessionId: 'session', trustProjectCode: false, attempted: true });
  _resetProjectCodeConsentForTests(); resetPluginBindingStateForTests();
  resetAnalyticsConsent(); resetAnalyticsSessionDecline();
});
afterEach(() => {
  Object.assign(viewerService, { sessionId: '', trustProjectCode: false, attempted: false });
  _resetProjectCodeConsentForTests(); resetPluginBindingStateForTests();
  resetAnalyticsConsent(); resetAnalyticsSessionDecline(); setAppConfig(initialConfig);
  vi.restoreAllMocks();
});

describe('viewer service start gates', () => {
  it('declines configured analytics without consent in a fresh service profile', async () => {
    setAppConfig({ ...initialConfig, analytics: { googleAnalyticsId: 'G-TEST' } });
    expect(await requireAnalyticsConsent('?consent=decline')).toBe('declined');
    expect(hasAnalyticsConsent()).toBe(false);
    expect(document.getElementById('rv-consent-gate-root')).toBeNull();
  });

  it('allows project code only for an attested run with explicit trust, without persisting', async () => {
    expect(await requestProjectCodeConsent(request)).toBe(false);
    setProjectCodeConsent('p', true);
    expect(await requestProjectCodeConsent(request)).toBe(false);
    _resetProjectCodeConsentForTests();
    viewerService.trustProjectCode = true;
    expect(await requestProjectCodeConsent(request)).toBe(true);
    expect(projectCodeConsent('p')).toBeNull();
    viewerService.sessionId = '';
    expect(await requestProjectCodeConsent(request)).toBe(false);
  });

  it('never imports the runtime scriptRef sibling when trust is absent', async () => {
    const importer = vi.fn(async () => ({ default: { registerModelPlugins() {}, unregisterModelPlugins() {} } }));
    const source = { readBytes: async () => new TextEncoder().encode('export default {}').buffer as ArrayBuffer };
    const load = () => loadRuntimeScript(request.scriptRef, {
      source, importer, consent: () => requestProjectCodeConsent(request),
    });
    expect(await load()).toBeNull();
    expect(importer).not.toHaveBeenCalled();
    viewerService.trustProjectCode = true;
    expect(await load()).not.toBeNull();
    expect(importer).toHaveBeenCalledTimes(1);
    expect(projectCodeConsent('p')).toBeNull();
  });

  it('also blocks a bundled scriptRef before import and registration', async () => {
    const importer = vi.fn(async () => ({ registerModelPlugins: vi.fn(), unregisterModelPlugins: vi.fn() }));
    const manager = new ModelPluginManager({
      scriptRefProvider: () => request.scriptRef,
      projectFolderProvider: () => 'Plant',
      projectCodeAllowed: () => viewerService.trustProjectCode,
      importers: { '/src/models/Plant/plugins/index.ts': importer },
    });
    await manager.onModelLoading('/models/Cell.glb', {} as RVViewer);
    expect(importer).not.toHaveBeenCalled();
    expect(getPluginBindingState()).toEqual({ kind: 'bound', scriptRef: request.scriptRef });
  });
});
