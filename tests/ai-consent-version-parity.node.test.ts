// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2400 O7: the consent version lives in two repos. CONNECT's tray switch records
// AgentApproval.Version and GET /agent-approval hands it to the browser, which accepts it only when it
// equals AI_BRIDGE_CONSENT_VERSION. A drift would silently turn "always allow" off (or, worse, let an
// older consent pass), so this test reads the CONNECT constant when the sibling checkout exists. The
// mirror test in CONNECT (AgentApprovalVersionParityTests) reads this constant the same way.

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AI_BRIDGE_CONSENT_VERSION } from '../src/core/hmi/ai-consent-store';

// RV_CONNECT_DIR points at a CONNECT checkout that is not the sibling `realvirtual-Connect~`
// (worktrees, CI). Without either, the test has nothing to compare and passes.
const connect = process.env.RV_CONNECT_DIR ?? resolve(__dirname, '../../realvirtual-Connect~');

describe('AI consent version parity (WEB and CONNECT)', () => {
  it('uses a plain year-month version', () => {
    expect(AI_BRIDGE_CONSENT_VERSION).toMatch(/^\d{4}-\d{2}$/);
  });

  it('equals AgentApproval.Version in CONNECT when the sibling exists', () => {
    const path = resolve(connect, 'src/Connect/Core/AgentApproval.cs');
    if (!existsSync(path)) return;
    const match = /const\s+string\s+Version\s*=\s*"([^"]+)"/.exec(readFileSync(path, 'utf8'));
    expect(match, 'AgentApproval.Version not found').not.toBeNull();
    expect(match![1]).toBe(AI_BRIDGE_CONSENT_VERSION);
  });
});
