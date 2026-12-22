// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Settings ▸ AI "Set up AI" (plan-2499 F11, gate row 2): the same setup flow as the AI window's card, in the
 * community build too (no private import). Rendered by SettingsPanel beside the CONNECT channel row and OUTSIDE
 * `AiBridgeGate`: a device that never acknowledged the browser consent must still see what is missing and be able
 * to use "Enable AI", whose native CONNECT dialog shows the same scope and safety sentence word for word. Lazy:
 * SettingsPanel reaches it through `deferredComponent`, and it loads the checklist with it.
 *
 * Without the AI window (no private AI plugin registered an entry handler) the checklist shows the community row
 * set: no AI-window or CLI rows, the terminal-client row instead, and "Enable AI" never asks for the prompt window
 * (plan-2499 F5).
 */

import { useState, type ReactNode } from 'react';
import { Box, Button, Typography } from '@mui/material';
import { useViewer } from '../../../hooks/use-viewer';
import { useMcpBridge } from '../../../hooks/use-mcp-bridge';
import type { McpBridgePluginAPI } from '../../types/plugin-types';
import { AiSetupFlow } from '../AiSetupChecklist';
import { AiBridgeConsentDialog } from '../AiBridgeGate';
import { getAiEntryHandler } from '../ai-entry-store';
import { acceptAiBridgeAccess, useAiBridgeConsent } from '../ai-consent-store';
import { SettingsSection } from './settings-helpers';

export function AiSetupSection({ onFirstStatus }: { onFirstStatus?: (canPrompt: boolean) => void }) {
  const viewer = useViewer();
  const mcp = useMcpBridge();
  const bridge = viewer.getPlugin<McpBridgePluginAPI>('mcp-bridge') ?? null;
  // Read when the section mounts: the private AI plugin registers its entry handler at startup.
  const [aiWindow] = useState(() => getAiEntryHandler() !== null);
  return (
    <SettingsSection id="ai-setup" title="Set up AI">
      <AiSetupFlow
        backend="claude"
        aiControl={bridge ? (mcp.aiEnabled ?? mcp.enabled) : null}
        channelFailure={mcp.connected ? null : mcp.failure}
        channelConnected={bridge ? mcp.connected : null}
        bridge={bridge}
        aiWindow={aiWindow}
        onFirstStatus={onFirstStatus}
      />
    </SettingsSection>
  );
}

/**
 * The consent gate of Settings ▸ AI while "Enable AI" is the primary path (plan-2499 F3): CONNECT answered and can
 * show its own dialog, which replaces the browser's "Got it" when the tab switches AI control on after a Yes. So the
 * browser dialog does not open by itself; it stays one click away ("Review access…"), exactly as after "Not now" in
 * `AiBridgeGate`. Without `canPrompt` SettingsPanel keeps the unchanged `AiBridgeGate` with its automatic dialog.
 * Lives here, not in the eager `AiBridgeGate.tsx`, so the eager graph does not grow.
 */
export function AiBridgeQuietGate({ children }: { children: ReactNode }) {
  const consented = useAiBridgeConsent();
  const [open, setOpen] = useState(false);
  if (consented) return <>{children}</>;
  return (
    <Box data-testid="ai-consent-gate">
      <Typography sx={{ fontSize: 12, color: 'text.secondary', lineHeight: 1.6 }}>
        The AI Bridge stays closed until you have seen what it may reach on this device. Enable AI above asks once
        in realvirtual CONNECT.
      </Typography>
      <Button size="small" variant="outlined" onClick={() => setOpen(true)} sx={{ mt: 1, textTransform: 'none' }}>
        Review access…
      </Button>
      <AiBridgeConsentDialog
        open={open}
        onAcknowledge={() => { void acceptAiBridgeAccess(); }}
        onConfigure={() => { void acceptAiBridgeAccess(); }}
        onClose={() => setOpen(false)}
      />
    </Box>
  );
}
