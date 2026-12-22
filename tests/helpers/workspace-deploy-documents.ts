// SPDX-License-Identifier: AGPL-3.0-only

//! Both runtime modules and their declarations belong to every delivered workspace tier.
export const DEPLOY_DOCUMENT_SCRIPT_FILES = [
  'scripts/lib/deploy-document-integrity.mjs', 'scripts/lib/deploy-document-integrity.d.mts',
  'scripts/lib/deploy-probe-http.mjs', 'scripts/lib/deploy-probe-http.d.mts',
  'scripts/lib/rv-publish-draco.mjs', 'scripts/lib/rv-publish-draco.d.mts',
  'scripts/compress-glb.mjs', 'scripts/compress-glb.d.mts',
  'scripts/lib/rv-schema-value-check.mjs',
  'scripts/lib/rv-project-json.mjs', 'scripts/lib/rv-project-json.d.mts',
  'scripts/_rv-provenance.mjs', 'scripts/_rv-provenance.d.mts',
];
