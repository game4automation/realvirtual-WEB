// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2499 Phase 2 (gate row 12): CONNECT's "Enable AI" dialog replaces the browser's "Got it" only when
// it shows the browser consent's scope lines and safety sentence WORD FOR WORD. The browser text lives in
// AiBridgeGate.tsx (AI_CONSENT_SCOPE, AI_CONSENT_SAFETY; kept there because that file is eager and a
// separate module would grow the eager source graph); CONNECT mirrors it in Core/AiSetupConsentText.cs.
// This test reads the C# file from the sibling CONNECT checkout, like ai-consent-version-parity, and
// compares character by character. CONNECT's AiSetupConsentTextTests pins its side by hash.

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AI_CONSENT_SAFETY, AI_CONSENT_SCOPE } from '../src/core/hmi/AiBridgeGate';

// RV_CONNECT_DIR points at a CONNECT checkout that is not the sibling `realvirtual-Connect~`
// (worktrees, CI). Without either, the test has nothing to compare and passes.
const connect = process.env.RV_CONNECT_DIR ?? resolve(__dirname, '../../realvirtual-Connect~');
const CS_PATH = resolve(connect, 'src/Connect/Core/AiSetupConsentText.cs');

/** Decodes the C# regular string literal escapes this file may use. */
function csString(literal: string): string {
  return literal.replace(/\\(["\\])/g, '$1');
}

function readCSharp(): { scope: [string, string][]; safety: string } | null {
  if (!existsSync(CS_PATH)) return null;
  const source = readFileSync(CS_PATH, 'utf8');
  const block = /Scope\s*=\s*\[([\s\S]*?)\];/.exec(source);
  expect(block, 'AiSetupConsentText.Scope not found').not.toBeNull();
  const scope = [...block![1].matchAll(/\(\s*"((?:[^"\\]|\\.)*)"\s*,\s*"((?:[^"\\]|\\.)*)"\s*\)/g)]
    .map((m) => [csString(m[1]), csString(m[2])] as [string, string]);
  const safety = /const\s+string\s+Safety\s*=\s*"((?:[^"\\]|\\.)*)";/.exec(source);
  expect(safety, 'AiSetupConsentText.Safety not found').not.toBeNull();
  return { scope, safety: csString(safety![1]) };
}

describe('AI consent text parity (browser consent and CONNECT Enable AI dialog)', () => {
  it('has the four scope lines and the safety sentence', () => {
    expect(AI_CONSENT_SCOPE.map(([label]) => label)).toEqual(['Scene', 'Signals', 'Simulation', 'Operator panel']);
    expect(AI_CONSENT_SAFETY).toMatch(/machine's own safety system must protect people\.$/);
  });

  it('CONNECT shows the same scope lines, character by character', () => {
    const cs = readCSharp();
    if (!cs) return;
    expect(cs.scope).toEqual(AI_CONSENT_SCOPE.map(([label, text]) => [label, text]));
  });

  it('CONNECT shows the same safety sentence, character by character', () => {
    const cs = readCSharp();
    if (!cs) return;
    expect(cs.safety).toBe(AI_CONSENT_SAFETY);
  });
});
