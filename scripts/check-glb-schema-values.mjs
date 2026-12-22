// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { scanGlbSchemaValues } from './lib/rv-schema-value-check.mjs';

try {
  const roots = process.argv.slice(2);
  if (!roots.length) throw new Error('Usage: node scripts/check-glb-schema-values.mjs <folder...>');
  const { checked, encrypted, findings, errors } = scanGlbSchemaValues(roots);
  if (findings.length) console.table(findings);
  if (errors.length) console.table(errors);
  console.log(`${checked} GLBs checked, ${findings.length} schema value violations, ${errors.length} read errors, ${encrypted.length} encrypted (RVE1) skipped`);
  process.exitCode = findings.length || errors.length ? 1 : 0;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
