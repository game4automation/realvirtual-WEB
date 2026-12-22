// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { bindFixture, expectSceneKept, readOnly, sceneState, settleEditor } from './helpers/bind-admission-fixture';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { setReceiverRestrictions, RECEIVER_EDIT_REFUSAL } from '../src/core/share/rv-receiver-restrictions';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { useMode } from '../src/hooks/use-mode';
import { ProblemsPanel, setProblemsPanelOpen } from '../src/core/hmi/ProblemsPanel';
import { getProblems } from '../src/core/hmi/problems-store';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { configureUsageGate, settleUsageGate } from '../src/core/hmi/usage-gate';
import { resetTermsGateForTests } from '../src/core/hmi/terms-gate';
import { revokeTermsConsent } from '../src/core/hmi/terms-consent-store';
import { installRealTermsUi } from './helpers/install-terms-ui';
installRealTermsUi();
const boot = bindFixture();
afterEach(() => {
  cleanup(); setProblemsPanelOpen(false, false); settleUsageGate(); resetTermsGateForTests(); revokeTermsConsent();
  delete (navigator as unknown as Record<string, unknown>).webdriver;
});
function EditorButton() {
  const mode = useMode();
  return <button onClick={() => mode.setMode('editor')}>Enter editor</button>;
}
function refusalText(result: unknown): string {
  if (!result || typeof result !== 'object') return '';
  const r = result as Record<string, unknown>;
  return String(r.error ?? r.reason ?? (r.value && refusalText(r.value)) ?? '');
}
describe('plan-2650 9.7: UI, commands and web_execute share the admission reason', { timeout: 120_000 }, () => {
  for (const writable of [false, true]) {
    it.each(['ui', 'mcp', 'web_execute', 'hook'] as const)(`receiver locked, writable=${writable}: %s refuses without activating`, async origin => {
      const w = await boot();
      const before = sceneState(w), reason = RECEIVER_EDIT_REFUSAL;
      readOnly(w, writable);
      setReceiverRestrictions({ edit: true, export: false });
      const changing = vi.fn(); w.viewer.on('mode-changing', changing);
      const bind = vi.spyOn(w.store, 'beginProjectionHandover');
      await commandRegistry.preload(['workspace.setMode'], w.viewer);
      if (origin === 'hook') {
        render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={w.viewer}>
          <EditorButton /><ProblemsPanel />
        </RVViewerProvider></ThemeProvider>);
        setProblemsPanelOpen(true, false);
        fireEvent.click(screen.getByText('Enter editor'));
        await waitFor(() => expect(getProblems().some(p => `${p.title} ${p.detail ?? ''}`.includes(reason))).toBe(true));
        expect(screen.getAllByText(reason, { exact: false }).some(el => el.getClientRects().length > 0)).toBe(true);
      } else {
        const enabled = commandRegistry.enabled('workspace.setMode', { mode: 'editor' }, w.viewer);
        expect(enabled).toMatchObject({ reason });
        const result = origin === 'web_execute'
          ? JSON.parse(await new McpCommandTools(() => w.viewer).webExecute('workspace.setMode', '{"mode":"editor"}'))
          : await commandRegistry.execute('workspace.setMode', { mode: 'editor' }, { origin, viewer: w.viewer });
        expect(refusalText(result)).toBe(reason);
      }
      await settleEditor(w);
      expect(w.viewer.modes.refusalReason('editor')).toBe(reason);
      expect(changing).not.toHaveBeenCalled(); expect(bind).not.toHaveBeenCalled();
      expect(w.viewer.modes.activeMode).toBe('hmi'); expectSceneKept(w, before);
    });
  }
  it.each([false, true])('existing terms consent: accepted=%s', async accepted => {
    const w = await boot();
    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: false });
    revokeTermsConsent(); await configureUsageGate(true, 'demo');
    const before = sceneState(w), changing = vi.fn(); w.viewer.on('mode-changing', changing);
    const entry = w.viewer.modes.setModeAsync('editor');
    await waitFor(() => expect(document.querySelector('[data-testid="rv-terms-gate-accept"]')).not.toBeNull());
    expect(changing).not.toHaveBeenCalled(); expectSceneKept(w, before);
    const answer = document.querySelector<HTMLElement>(accepted
      ? '[data-testid="rv-terms-gate-accept"]' : '[data-testid="rv-terms-gate-not-now"]')!;
    fireEvent.click(answer);
    expect(await entry).toBe(accepted); await settleEditor(w);
    if (accepted) expect(w.store.projectionSuspended).toBe(true);
    else {
      expect(w.viewer.modes.lastRefusal).toBe('Terms of use not accepted.');
      expect(changing).not.toHaveBeenCalled(); expectSceneKept(w, before);
    }
  });
});
