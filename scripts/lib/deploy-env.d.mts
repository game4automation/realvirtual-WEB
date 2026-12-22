// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export interface DeployEnvOptions {
  root?: string;
  env?: Record<string, string | undefined>;
}
export function resolveDeployEnvFile(options?: DeployEnvOptions & {
  exists?: (file: string) => boolean;
}): { file: string; source: 'RV_WEB_DEPLOY_ENV' | '.env.production' | '.env' } | { file: null; source: null };
export function loadDeployEnv(options?: DeployEnvOptions & {
  fallbackRoots?: string[];
  log?: (line: string) => void;
}): Record<string, string | undefined>;
