// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeEnv, parseDotEnvText } from './rv-dotenv.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../..', import.meta.url));

//! Select a credential file without reading its values; shell/CI values still win.
export function resolveDeployEnvFile({ root = DEFAULT_ROOT, env = process.env, exists = existsSync } = {}) {
  if (env.RV_WEB_DEPLOY_ENV) {
    const file = resolve(env.RV_WEB_DEPLOY_ENV);
    if (!exists(file)) throw new Error(`RV_WEB_DEPLOY_ENV file does not exist: ${file}`);
    return { file, source: 'RV_WEB_DEPLOY_ENV' };
  }
  for (const source of ['.env.production', '.env']) {
    const file = join(root, source);
    if (exists(file)) return { file, source };
  }
  return { file: null, source: null };
}

//! Read the selected credentials without copying files or overriding shell values.
export function loadDeployEnv({ root = DEFAULT_ROOT, env = process.env,
  fallbackRoots = [], log = console.log } = {}) {
  const selected = resolveDeployEnvFile({ root, env });
  const files = selected.file ? [selected] : [];
  // Preserve the existing local fallback for keys absent from .env.production.
  // An explicit external file is the sole file source and is only ever read.
  if (selected.source === '.env.production' && existsSync(join(root, '.env'))) {
    files.push({ file: join(root, '.env'), source: '.env' });
  }
  // Delivered workspaces also accept credentials beside the viewer folder.
  if (selected.source !== 'RV_WEB_DEPLOY_ENV') {
    for (const dir of fallbackRoots) {
      for (const source of ['.env.production', '.env']) {
        const file = join(dir, source);
        if (existsSync(file)) files.push({ file, source });
      }
    }
  }
  for (const { file, source } of files) {
    log(`[deploy] credentials from ${file} (${source})`);
    mergeEnv(parseDotEnvText(readFileSync(file, 'utf8')), 'firstNonEmpty', env);
  }
  return env;
}
