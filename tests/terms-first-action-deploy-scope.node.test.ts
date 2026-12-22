// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';

// Thomas 2026-11-27, legal sign-off on "may the public demo start without a consent dialog":
// "Ja darf sie". termsOnFirstAction is switched on for the PUBLIC DEMO ONLY: bunny-deploy calls
// injectTermsOnFirstActionIntoSettings once, gated by demoWelcomeForTarget (`--demo --path demo`;
// the target matrix is tests/bunny-deploy.node.test.ts). Customer, hosted and private delivery
// scripts keep the blocking terms gate at start, so nothing else may write the switch, and the
// committed public/settings.json never carries it (an operator sets it per deployment).
it('only bunny-deploy switches termsOnFirstAction on, and only through the demo-target helper', () => {
  const offenders: string[] = [];
  const publicScripts = resolve(__dirname, '..', 'scripts');
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) { if (name !== 'node_modules') walk(full); continue; }
      if (!/\.(mjs|cjs|js|ts|mts)$/.test(name) || name.endsWith('.d.mts')) continue;
      const src = readFileSync(full, 'utf8');
      const calls = (src.match(/injectTermsOnFirstActionIntoSettings\s*\(/g) ?? []).length;
      if (full === join(publicScripts, '_bunny-lib.mjs')) {
        // the helper is defined here (and writes the value); nothing else in it may call it
        if (calls !== 1) offenders.push(`${full} (calls the helper)`);
        continue;
      }
      if (full === join(publicScripts, 'bunny-deploy.mjs')) {
        // exactly one call, fed by the public-demo decision
        if (calls !== 1 || !/injectTermsOnFirstActionIntoSettings\([^\n]*?, termsOnFirstAction === true\b/.test(src)
          || !/termsOnFirstAction: demoWelcome\b/.test(src)) offenders.push(`${full} (call not gated by demoWelcomeForTarget)`);
        continue;
      }
      if (calls > 0 || /termsOnFirstAction\s*[:=]\s*true/.test(src)) offenders.push(full);
    }
  };
  walk(publicScripts);
  // the private delivery/deploy scripts, when the sibling checkout is present
  const privateScripts = resolve(__dirname, '..', '..', 'realvirtual-WebViewer-Private~', 'scripts');
  if (existsSync(privateScripts)) walk(privateScripts);
  expect(offenders).toEqual([]);
  const publicSettings = resolve(__dirname, '..', 'public', 'settings.json');
  if (existsSync(publicSettings)) expect(JSON.parse(readFileSync(publicSettings, 'utf8')).termsOnFirstAction).not.toBe(true);
});
