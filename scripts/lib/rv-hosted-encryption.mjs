// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

//! plan-2310: the ONE hosted-encryption mode resolution (register + env). A leaf module with no
//! imports, so the register loader (_rv-customers.mjs) and the stager (_bunny-lib.mjs) share it
//! without importing each other (plan-604: the deploy library must not pull the register in).

// Shared by the register helpers and the stager without importing the private
// delivery machinery into the reusable deploy library. Missing fragments are
// provisioned by the deploy preflight, which alone can persist them.
export function resolveHostedEncryption(customer, env = process.env) {
  const trimmed = (v) => typeof v === 'string' && v.trim() ? v.trim() : null;
  const envPassword = trimmed(env?.RV_DEPLOY_PASSWORD);
  const envFragment = trimmed(env?.RV_DEPLOY_FRAGMENT);
  const configuredMode = customer?.hosted?.mode;
  const password = envPassword ?? trimmed(customer?.hosted?.password);
  const fragment = envFragment ?? trimmed(customer?.hosted?.fragment);
  const problems = [];
  if (configuredMode !== undefined && configuredMode !== 'password' && configuredMode !== 'link-key') {
    problems.push('hosted.mode must be "password" or "link-key" when present.');
  }
  const mode = configuredMode === undefined ? (password ? 'password' : null)
    : (configuredMode === 'password' || configuredMode === 'link-key' ? configuredMode : null);
  if (mode === 'password' && !password) problems.push('hosted.mode "password" requires hosted.password or RV_DEPLOY_PASSWORD.');
  if (fragment !== null && !/^[A-Za-z0-9_-]{43}$/.test(fragment)) {
    problems.push('The hosted fragment must be the base64url of 32 bytes (43 characters).');
  }
  return {
    mode,
    password: mode === 'link-key' ? null : password,
    fragment,
    source: mode === 'link-key' ? (envFragment ? 'env' : (customer ? 'register' : null))
      : (password ? (envPassword ? 'env' : 'register') : null),
    problems,
  };
}
