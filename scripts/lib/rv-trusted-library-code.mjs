// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readGlb, CHUNK_BIN } from './rv-glb.mjs';
import { isContainedPath } from '../../src/core/project/rv-library-trim-core.mjs';
import { CONTENT_TRUST_LIMITS, inventoryGlbCode, nativeConsentPayload } from '../../src/core/engine/rv-code-trust-inventory.mjs';

export const BUILD_TRUSTED_CODE_FILE = 'src/core/engine/rv-build-trusted-code.ts';
export const HOSTED_LIBRARY_PROJECT_ID = 'prj_realvirtual_hosted_library';
// Build-tool policy, never a project/manifest claim. The clean main proof alone
// must not let an unrelated repository with an authored same-id manifest mint trust.
const HOSTED_LIBRARY_REPOSITORIES = new Set([
  'https://git.realvirtual.io/rv-internal/realvirtual-library.git',
  'ssh://git@git.realvirtual.io/rv-internal/realvirtual-library.git',
  'git@git.realvirtual.io:rv-internal/realvirtual-library.git',
]);

function defaultGit(args, cwd) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_') && key !== 'GIT_TERMINAL_PROMPT') delete env[key];
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env, windowsHide: true });
  return { status: result.error ? null : result.status, stdout: result.stdout };
}

function verifySource(folder, git) {
  const proof = args => {
    const result = git(args, folder);
    if (result?.status !== 0 || typeof result.stdout !== 'string') throw new Error('Cannot verify hosted-library code source.');
    return result.stdout.trim();
  };
  if (!HOSTED_LIBRARY_REPOSITORIES.has(proof(['config', '--get', 'remote.origin.url']))) {
    throw new Error('Hosted-library code evidence requires the approved library repository.');
  }
  if (proof(['symbolic-ref', '--quiet', '--short', 'HEAD']) !== 'main'
    || proof(['status', '--porcelain=v1', '--untracked-files=all'])) {
    throw new Error('Hosted-library code evidence requires a clean main branch.');
  }
  const head = proof(['rev-parse', '--verify', 'HEAD']);
  if (!head || head !== proof(['rev-parse', '--verify', 'refs/remotes/origin/main'])) {
    throw new Error('Hosted-library code evidence requires HEAD = local origin/main (no fetch).');
  }
  return head;
}

// Node's one container reader; the inventory above is shared with the runtime.
// A child's Path/DocHash is never fetched or accepted as trust evidence.
const readers = {
  readJson(bytes) { try { return readGlb(bytes).json; } catch { return null; } },
  unpack(bytes, budget) {
    const glb = readGlb(bytes), out = [];
    const records = glb.json.asset?.extras?.realvirtual?.parametricChildren;
    if (!Array.isArray(records)) return out;
    let bin = null, offset = glb.restOffset, used = 0;
    while (offset + 8 <= bytes.byteLength) {
      const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
      const length = view.getUint32(0, true), type = view.getUint32(4, true);
      if (offset + 8 + length > bytes.byteLength) break;
      if (type === CHUNK_BIN) { bin = bytes.subarray(offset + 8, offset + 8 + length); break; }
      offset += 8 + length;
    }
    for (const rec of records) {
      if (!rec || typeof rec.Family !== 'string' || typeof rec.DocHash !== 'string') continue;
      if (out.length >= budget.count || !Number.isSafeInteger(rec.byteLength)
        || rec.byteLength <= 0 || used + rec.byteLength > budget.bytes) break;
      const def = Number.isSafeInteger(rec.bufferView) && rec.bufferView >= 0 ? glb.json.bufferViews?.[rec.bufferView] : null;
      const start = def?.byteOffset ?? 0;
      if (!bin || !def || (def.buffer ?? 0) !== 0 || !Number.isSafeInteger(start) || start < 0
        || !Number.isSafeInteger(def.byteLength) || rec.byteLength > def.byteLength || start + rec.byteLength > bin.byteLength) continue;
      out.push(Uint8Array.from(bin.subarray(start, start + rec.byteLength))); used += rec.byteLength;
    }
    return out;
  },
};

function readSourceGlb(folder, rel) {
  if (!isContainedPath(rel)) throw new Error(`Invalid hosted-library code file: ${rel}`);
  let abs = folder;
  for (const part of ['', ...rel.split('/')]) {
    if (part) abs = join(abs, part);
    if (lstatSync(abs).isSymbolicLink()) throw new Error(`Linked hosted-library code file: ${rel}`);
  }
  const bytes = readFileSync(abs);
  if (!readers.readJson(bytes)) throw new Error(`Unreadable hosted-library code file: ${rel}`);
  return bytes;
}

/** Called only by staging, on the selected source rows, before compilation.
 * Unverified sources and carried delivery copies never acquire new evidence. */
export function collectTrustedLibraryCode(library, keys, { git = defaultGit } = {}) {
  if (library.projectId !== HOSTED_LIBRARY_PROJECT_ID) return;
  const folder = resolve(library.source.folder);
  const glbs = library.files.filter(path => /\.glb$/i.test(path));
  // No generator means no evidence to mint and no additional trust proof.
  // These probe bytes are discarded; after proof we read the source again.
  const hasCode = glbs.some(rel => {
    for (const entry of inventoryGlbCode(readSourceGlb(folder, rel), readers)) if (entry.kind !== 'WebComponent') return true;
    return false;
  });
  if (!hasCode) return;
  const head = verifySource(folder, git);
  const trackedResult = git(['ls-files', '-z', '--', '.'], folder);
  if (trackedResult?.status !== 0 || typeof trackedResult.stdout !== 'string') throw new Error('Cannot verify tracked hosted-library code files.');
  const tracked = new Set(trackedResult.stdout.split('\0').filter(Boolean));
  const pending = new Set();
  let chars = 0;
  for (const rel of glbs) {
    if (!isContainedPath(rel) || !tracked.has(rel)) throw new Error(`Unverified hosted-library code file: ${rel}`);
    const bytes = readSourceGlb(folder, rel);
    for (const { kind, code } of inventoryGlbCode(bytes, readers)) {
      if (kind === 'WebComponent') continue;
      const key = createHash('sha256').update(nativeConsentPayload(kind, code), 'utf8').digest('hex');
      if (pending.has(key)) continue;
      chars += code.length;
      pending.add(key);
      if (new Set([...pending, ...keys]).size > CONTENT_TRUST_LIMITS.keys || chars > CONTENT_TRUST_LIMITS.sourceChars) {
        throw new Error('Hosted-library code inventory exceeds the runtime trust budget.');
      }
    }
  }
  if (head !== verifySource(folder, git)) throw new Error('Hosted-library code source changed during inventory.');
  for (const key of pending) keys.add(key);
}

/** Always replace the staged source module, including an empty build. Never
 * inherit a generated allowlist from the source checkout or a previous staging. */
export function writeBuildTrustedCode(coreRoot, keys) {
  const values = [...new Set(keys)].sort();
  if (values.length > CONTENT_TRUST_LIMITS.keys || values.some(key => !/^[a-f0-9]{64}$/.test(key))) throw new Error('Invalid build code evidence.');
  const path = join(coreRoot, BUILD_TRUSTED_CODE_FILE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '// SPDX-License-Identifier: AGPL-3.0-only\n'
    + '// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>\n'
    + '// Generated in staging from verified hosted-library bytes; compiled app evidence.\n'
    + `export const BUILD_TRUSTED_CODE_KEYS: readonly string[] = Object.freeze(${JSON.stringify(values)});\n`);
}

/** One staging's accumulated evidence, shared by every trimmed project and written last. */
export function createTrustedLibraryCodeStaging(coreRoot, initialKeys = []) {
  const keys = new Set(initialKeys);
  return {
    keys,
    write: () => writeBuildTrustedCode(coreRoot, keys),
  };
}
