// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ScriptConsentHost } from '../src/core/hmi/ScriptConsentHost';
import {
  _resetCodeConsentForTests, answerCodeConsent, pendingCodeConsent,
  registerCodeConsentHost, requestCodeConsent, requestScriptCodeConsent,
} from '../src/core/project/rv-code-consent';

// An empty module: the lazy wrapper's access to its export throws (vitest's missing-export guard),
// which rejects the dynamic import exactly like a failed chunk load.
vi.mock('../src/core/hmi/ScriptConsentDialog', () => ({}));

afterEach(() => { cleanup(); _resetCodeConsentForTests(); vi.restoreAllMocks(); });

it('rejects script and attach questions on lazy import failure, releasing a queued project question', async () => {
  _resetCodeConsentForTests();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const releaseProject = registerCodeConsentHost('project');
  try {
    render(<ScriptConsentHost />);
    let script!: Promise<boolean>, attach!: Promise<boolean | 'stop'>, project!: Promise<boolean>;
    act(() => {
      script = requestScriptCodeConsent('https://foreign.test', 1, {});
      attach = requestCodeConsent({ kind: 'live-attach', key: 'live-attach:interfaceActive', scope: {} });
      project = requestCodeConsent({ kind: 'project', key: 'project:failure-test', projectId: 'failure-test',
        projectName: 'Project', scriptRef: 'plugins/main.js' });
    });
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('could not be loaded'));
    expect(await script).toBe(false);
    expect(await attach).toBe(false);
    expect(pendingCodeConsent()).toMatchObject({ kind: 'project' });
    act(() => answerCodeConsent(pendingCodeConsent()!.id, true));
    expect(await project).toBe(true);
    expect(await requestScriptCodeConsent('https://later.test', 1, {})).toBe(false);
    expect(pendingCodeConsent()).toBeNull();
  } finally { releaseProject(); }
});
