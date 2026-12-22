// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { catalogChangedBinaries, catalogEntryBinaryRel, findCatalogFiles, findProjectManifestFiles } from '../_bunny-lib.mjs';
import { withDerivedDocuments } from '../_rv-manifest.mjs';
import { requestPublishProbe, retryPublishProbe } from './deploy-probe-http.mjs';

//! Extend the existing catalog comparison to every published project, with one GET per manifest.
export async function manifestHashDiff(client, localDir, remotePrefix, report = () => {}) {
  const prefix = String(remotePrefix || '').replace(/^\/+|\/+$/g, '');
  const changed = new Set();
  for (const rel of new Set([...findCatalogFiles(localDir), ...findProjectManifestFiles(localDir)])) {
    let remote = null;
    try { remote = await client.getFileIfExists(prefix ? `${prefix}/${rel}` : rel); }
    catch { /* An unreadable live manifest forces its hashed documents just like a missing one. */ }
    for (const bin of catalogChangedBinaries(localDir, rel, remote)) {
      changed.add(bin);
      report(bin);
    }
  }
  return changed;
}

//! Hash incrementally: a model can exceed the deploy pool's entire memory budget.
async function hashStream(stream) {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

//! Document paths are resolved by the same rule as upload selection, including shared libraries.
export function manifestDocumentRels(distDir) {
  const rels = new Set();
  for (const manifestRel of findProjectManifestFiles(distDir)) {
    const manifest = withDerivedDocuments(JSON.parse(readFileSync(join(distDir, manifestRel), 'utf8')));
    for (const doc of manifest.documents ?? []) {
      const rel = catalogEntryBinaryRel(manifestRel, doc);
      if (rel) rels.add(rel);
    }
  }
  return [...rels];
}

//! Verify the staged bytes, including encryption envelopes, before recording a successful publish.
export async function verifyPublishedDocuments({ distDir, baseUrl, fetchImpl, sleep, timeoutMs, now = Date.now }) {
  const checks = [];
  for (const rel of manifestDocumentRels(distDir)) {
    const expected = await hashStream(createReadStream(join(distDir, rel)));
    const result = await retryPublishProbe(async () => {
      let received;
      try {
        const url = rel.split('/').map(encodeURIComponent).join('/') + `?rv-probe=${now()}`;
        const response = await requestPublishProbe(baseUrl, url, { fetchImpl, timeoutMs });
        if (response.error) throw new Error(response.error);
        if (response.status !== 200) {
          await response.body?.cancel();
          throw new Error(`HTTP ${response.status}`);
        }
        if (!response.body) throw new Error('empty response body');
        received = await hashStream(response.body);
      } catch (error) { received = `unreadable (${error.message})`; }
      return { findings: received === expected ? [] : [`${rel}: expected SHA-256 ${expected}, received ${received}`] };
    }, { sleep });
    if (result.findings.length) throw new Error(`Post-deploy document verification failed: ${result.findings.join('; ')}`);
    checks.push(rel);
  }
  return checks;
}

//! Dry runs compare source manifests without building; signing/encryption may force additional files.
export async function reportHashPreview(client, filtered, remotePrefix, { projects = [], projectDir = null, report = console.log } = {}) {
  const publicDir = join(filtered.coreRoot ?? dirname(filtered.distDir), 'public');
  const sources = [
    ...(existsSync(publicDir) && !projectDir ? [{ root: publicDir, prefix: '' }] : []),
    ...(projectDir && existsSync(join(publicDir, 'library')) ? [{ root: join(publicDir, 'library'), prefix: 'library/' }] : []),
    ...projects.map((project) => ({ root: project.srcDir, prefix: `projects/${project.code}/` })),
    ...(projectDir ? [{ root: projectDir, prefix: 'p/' }] : []),
  ];
  for (const { root, prefix } of sources) {
    const target = [remotePrefix, prefix].filter(Boolean).join('/').replace(/\/+$/, '');
    await manifestHashDiff(client, root, target, (rel) => report(`[dry-run] hash difference or missing live hash: would force ${prefix}${rel}`));
  }
}
