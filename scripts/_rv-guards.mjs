// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * _rv-guards — the single source of truth for "this must never leave the
 * building" (plan-700 §2.9, B10/B11).
 *
 * ## The problem this replaces
 *
 * Four independent lists said what a secret is and what must not be published:
 * `_workspace-lib.mjs` (delivery), `validate-project.mjs` (CI gate),
 * `bunny-deploy.mjs` (CDN publish) and the CONNECT repo's `stage-project.mjs`
 * (embedded build). They had already drifted — `connect/secrets.local.json`,
 * declared binding by plan-370 §3.8, appeared in none of them.
 *
 * A drifting denylist is worse than no denylist: it creates the belief that a
 * path is covered. So there is now exactly one list per concern, here, and a
 * drift test (`tests/rv-guards.node.test.ts`) fails the build if a caller grows
 * its own array again.
 *
 * ## What lives here and what does not
 *
 * Here: what is forbidden, and how to recognise it. Not here: how to walk a
 * tree or match a glob — that is `_rv-fs-utils.mjs`, which this module imports
 * and `_workspace-lib.mjs` imports too. Neither of those two imports the other,
 * which is the whole reason the split exists.
 *
 * ## Name-based, not content-sniffing
 *
 * Secret *files* are matched on their name. Content sniffing for keys produces
 * false positives on legitimate data — a GLB full of compressed bytes matches
 * any entropy heuristic — and a name rule is one a human can verify by reading
 * it. Content scanning exists too ({@link secretContentViolation}) but is
 * confined to text extensions and carries explicit schema exemptions.
 */

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join, posix } from 'node:path';

import { walk } from './_rv-fs-utils.mjs';

// ─── Secret files (matched on the file NAME) ─────────────────────────────

/**
 * Files that must never be committed into a project, delivered to a customer,
 * or uploaded to a CDN. Matched against the bare filename.
 *
 * `secrets.local.json` and `*.secrets.json` are the entries plan-370 §3.8
 * declared binding and that no list actually carried (B11): CONNECT reads
 * `connect/secrets.local.json` for gateway credentials, so it is precisely the
 * file a project is most likely to acquire and least likely to notice.
 *
 * Dotted copy suffixes (letters/digits/underscore/hyphen) and editor `~`
 * suffixes can repeat in any order. This covers arbitrary backups without
 * treating `my.pemx`, `credentials-guide.md` or `id_rsa_readme.md` as secrets.
 * Keep the browser's duplicate in rv-project-transport.ts in step; the B11
 * sample table in tests/rv-guards.node.test.ts exercises both predicates.
 */
export const SECRET_FILE_PATTERNS = Object.freeze([
  // Prefix, not exact: the delivery guard has always rejected any segment
  // starting with `.env`, and narrowing that here would silently weaken a
  // guard while appearing to consolidate it.
  /^\.env/i,
  /^\.npmrc(?:\.[\w-]+|~)*$/i,
  /(^|\.)mcp_auth_token(?:\.[\w-]+|~)*$/i,
  /^secrets\.local\.json(?:\.[\w-]+|~)*$/i,
  /^.*\.secrets\.json(?:\.[\w-]+|~)*$/i,
  /^.*\.pem(?:\.[\w-]+|~)*$/i,
  /^.*\.p12(?:\.[\w-]+|~)*$/i,
  /^.*\.pfx(?:\.[\w-]+|~)*$/i,
  /^.*\.snk(?:\.[\w-]+|~)*$/i,
  // Public SSH keys (and copies of those public keys) carry no private bytes.
  /^id_(rsa|dsa|ecdsa|ed25519)(?!\.pub(?:\.[\w-]+|~)*$)(?:\.[\w-]+|~)*$/i,
  /^.*\.keystore(?:\.[\w-]+|~)*$/i,
  /^credentials(\.json)?(?:\.[\w-]+|~)*$/i,
  /^service-account.*\.json(?:\.[\w-]+|~)*$/i,
  // CONNECT's atomic writer may leave secret bytes under a random helper name.
  /^\.rv-[0-9a-f]{32}\.(tmp|bak)(?:\.[\w-]+|~)*$/i,
  // Confidential contract documents. They are versioned in the private repo's
  // `.contracts/` folder and must never reach a delivery, a hosted deploy, a
  // CDN upload or an export — not even when someone copies the folder into a
  // project. Matched as a path segment, so everything beneath it is refused too.
  /^\.contracts(?:\.[\w-]+|~)*$/i,
]);

//! True when a bare filename is a secret-bearing file.
export function isSecretFileName(name) {
  return SECRET_FILE_PATTERNS.some((pattern) => pattern.test(name));
}

/**
 * True when any segment of a relative path is a secret-bearing file or a
 * directory named like one (`.env.d/`, `secrets.local.json/`).
 *
 * Segment-wise rather than filename-only, because the delivery guard has
 * always rejected a *directory* called `.env…` too, and dropping that would be
 * a silent weakening of an existing guard.
 */
export function isSecretPath(relPath) {
  return relPath.split(/[\\/]/).some((segment) => isSecretFileName(segment));
}

// ─── Denied project artefacts (publish / embed) ──────────────────────────

/**
 * TOP-LEVEL project folders that are code or machinery, not publishable assets.
 * Skipped at depth 1 only — a `docs/scripts/` folder is documentation content
 * and must still travel, which is why this is a separate, shallower rule than
 * {@link isDeniedProjectArtifactPath} rather than one merged predicate.
 *
 * `cad` holds the customer's original CAD sources (STEP/JT) that the editor
 * converted into the project's GLBs. A delivered viewer never reads them, and a
 * private deploy uploads assets unencrypted next to an encrypted model — so the
 * sources would be the one unprotected copy of the geometry behind the password.
 */
export const PROJECT_ASSET_SKIP_DIRS = Object.freeze([
  'models', 'plugins', 'scripts', 'node_modules', '.git', 'cad',
]);

/**
 * Path segments that are derived RAG/vector working data at any depth —
 * hundreds of megabytes whose only effect on a recipient is a slower download.
 */
const DENIED_ARTIFACT_SEGMENTS = Object.freeze(['index', 'runtime']);

/**
 * JSON files that are configuration or derived data, not assets.
 * `project-config.json` is CONNECT's gateway config and can carry API keys.
 */
export const DENIED_PROJECT_ASSET_FILES = Object.freeze([
  'project.json', 'project-config.json', 'llm.json', 'comments.json',
]);

//! True when a top-level project folder is code/machinery rather than an asset.
export function isProjectAssetSkipDir(name) {
  return PROJECT_ASSET_SKIP_DIRS.includes(name.toLowerCase());
}

/**
 * True when a project-relative path must never be published or embedded,
 * at any depth.
 *
 * Takes a project-relative POSIX path so it is testable without a filesystem;
 * callers holding absolute paths use {@link isDeniedProjectArtifact}.
 */
export function isDeniedProjectArtifactPath(relPath) {
  const segments = relPath.replace(/\\/g, '/').split('/').filter(Boolean).map((s) => s.toLowerCase());
  if (segments.length === 0) return false;
  const name = segments.at(-1);
  return segments.some((segment) => DENIED_ARTIFACT_SEGMENTS.includes(segment))
    || DENIED_PROJECT_ASSET_FILES.includes(name)
    || name.startsWith('vector-index')
    || name.endsWith('.summary.json')
    || name.endsWith('.key')
    || isSecretFileName(name);
}

//! Absolute-path form of {@link isDeniedProjectArtifactPath}. Paths outside the project are allowed.
export function isDeniedProjectArtifact(projectRoot, sourcePath) {
  const root = projectRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const candidate = sourcePath.replace(/\\/g, '/');
  if (!candidate.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return false;
  return isDeniedProjectArtifactPath(candidate.slice(root.length + 1));
}

// ─── Secret content scanning ─────────────────────────────────────────────

/** Extensions worth reading as text. Anything else is data, not source. */
export const SECRET_SCAN_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.jsx', '.json', '.md', '.txt',
  '.ps1', '.sh', '.html', '.xml', '.yml', '.yaml', '.pem', '.key',
]);

const PLAIN_TEXT_SECRET_EXTENSIONS = new Set(['.txt', '.pem', '.key']);
const KNOWN_SECRET_FORMAT = /\b(?:rqsty-sk-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b/;
const COMPACT_JWS_FORMAT = /\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/;
// A minified stylesheet chains long class names with dots (`.rv-a-long-name.rv-b-long-name.…`),
// which has the loose three-segment shape. In a compiled bundle only a token whose header is
// base64url JSON (`eyJ…`, as every compact JWS starts) counts.
const COMPACT_JWS_IN_BUNDLE = /\beyJ[A-Za-z0-9_-]{17,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/;
const HIGH_ENTROPY_FRAGMENT = /[A-Za-z0-9+/=_-]{32,}/g;
const HEX_DIGEST_LITERAL = /^[0-9a-fA-F]{32,}$/;
const SUBRESOURCE_INTEGRITY_LITERAL = /^(sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})$/;

//! The quote-pairing reader for files the TypeScript parser does not read.
//! `wordApostrophe` (plan-679 Phase 1): an apostrophe BETWEEN two letters (`don't`, `it's`)
//! opens nothing — prose in Markdown/HTML/YAML would otherwise pair two of them into one long
//! "literal" over unrelated text. Off for the JS-family fallback, which stays byte-identical to
//! the reader the guard had before the parser.
function extractStringLiterals(text, { wordApostrophe = false } = {}) {
  const values = [];
  for (let index = 0; index < text.length; index++) {
    const quote = text[index];
    if (quote !== '"' && quote !== "'" && quote !== '`') continue;
    if (wordApostrophe && quote === "'" && isLetter(text[index - 1]) && isLetter(text[index + 1])) continue;
    let value = '';
    for (index += 1; index < text.length; index++) {
      const char = text[index];
      if (char === '\\') {
        if (index + 1 < text.length) value += text[++index];
      } else if (char === quote) {
        values.push(value);
        break;
      } else {
        value += char;
      }
    }
  }
  return values;
}

function isLetter(char) {
  return typeof char === 'string' && /\p{L}/u.test(char);
}

// ─── JS-family sources through the TypeScript parser (plan-679 Phase 1) ───
//
// The quote pairer above treats every `'` as the start of a literal, comments included: two
// apostrophes in two comments of `runtime-stage-export.ts` became one "literal" spanning code,
// and the entropy heuristic refused every 6.5.0 delivery (worked around in f482cba4). A home-made
// lexer would have to re-learn regex-vs-division, JSX text and nested templates; the TypeScript
// parser already knows all three, so the JS family is read through it.
//
// The parser is resolved from THIS module (`import.meta.url`), i.e. from the node_modules of the
// checkout that runs the guard — never from the scanned tree, which before the build has none.

//! Source extensions read through the TypeScript parser.
export const PARSED_SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.jsx']);

let cachedTypeScript;

//! Default loader: `typescript` from the executing checkout, or `null` when it is not installed.
export function loadTypeScriptFromGuardModule() {
  if (cachedTypeScript !== undefined) return cachedTypeScript;
  try {
    cachedTypeScript = createRequire(import.meta.url)('typescript');
  } catch {
    cachedTypeScript = null;
  }
  return cachedTypeScript;
}

function scriptKindFor(ts, extension) {
  switch (extension) {
    case '.tsx': return ts.ScriptKind.TSX;
    case '.jsx': return ts.ScriptKind.JSX;
    case '.js': case '.mjs': case '.cjs': return ts.ScriptKind.JS;
    default: return ts.ScriptKind.TS;
  }
}

/**
 * Splits one JS-family source into what the scanner judges differently:
 *  - `literals` — string, template and regex literals, JSX attribute values (all StringLiteral);
 *  - `prose` — comments and JSX text.
 *
 * `createSourceFile` recovers from syntax errors and keeps every literal it read, so a broken
 * file is still scanned; diagnostics are not consulted.
 */
export function splitSourceLiteralsAndProse(ts, text, extension) {
  const file = ts.createSourceFile(`scan${extension}`, text, ts.ScriptTarget.Latest, false, scriptKindFor(ts, extension));
  const literals = [];
  const prose = [];
  const seenComments = new Set();
  const collectComments = (ranges) => {
    for (const range of ranges ?? []) {
      if (seenComments.has(range.pos)) continue;
      seenComments.add(range.pos);
      prose.push(text.slice(range.pos, range.end));
    }
  };
  const isJsDoc = (node) => node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode;
  const visit = (node) => {
    if (isJsDoc(node)) return;
    switch (node.kind) {
      case ts.SyntaxKind.StringLiteral:
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
      case ts.SyntaxKind.TemplateHead:
      case ts.SyntaxKind.TemplateMiddle:
      case ts.SyntaxKind.TemplateTail:
      case ts.SyntaxKind.RegularExpressionLiteral:
        literals.push(node.text);
        break;
      case ts.SyntaxKind.JsxText:
        prose.push(node.text);
        break;
      default:
        break;
    }
    const children = node.getChildren(file);
    if (children.length === 0) {
      // A leaf token: every comment is leading or trailing trivia of some token.
      collectComments(ts.getLeadingCommentRanges(text, node.pos));
      collectComments(ts.getTrailingCommentRanges(text, node.end));
      return;
    }
    for (const child of children) visit(child);
  };
  visit(file);
  return { literals, prose };
}

/**
 * What one file offers the scanner, split by how it is judged:
 * `literals` get every rule (token formats, licence keys, entropy); `prose` (comments, JSX text)
 * gets the token formats only — a token in a comment is a leak, but prose is not where the
 * entropy heuristic belongs (it is what made the comment false positive).
 *
 * `parser: 'typescript' | 'fallback' | 'none'` says how a JS-family file was read.
 * Options: `loadTypeScript` (test injection), `requireParser` (throw instead of falling back),
 * `onFallback(message)` (called on every fallback read).
 */
export function secretScanParts(text, relativePath, extension, options = {}) {
  if (extension === '.json') {
    try {
      return { literals: collectJsonStringValues(JSON.parse(text), relativePath), prose: [], parser: 'none' };
    } catch { /* malformed JSON is scanned as ordinary text */ }
  }
  if (PARSED_SOURCE_EXTENSIONS.has(extension)) {
    const ts = (options.loadTypeScript ?? loadTypeScriptFromGuardModule)();
    if (ts) {
      const { literals, prose } = splitSourceLiteralsAndProse(ts, text, extension);
      return { literals, prose, parser: 'typescript' };
    }
    const message = 'secret scanner: the TypeScript parser (devDependency `typescript`) is not '
      + `installed next to scripts/_rv-guards.mjs; ${relativePath} cannot be read comment-aware.`;
    if (options.requireParser) throw new Error(`${message} Run npm ci in the delivering checkout.`);
    options.onFallback?.(message);
    return { literals: extractStringLiterals(text), prose: [], parser: 'fallback' };
  }
  const literals = extractStringLiterals(text, { wordApostrophe: true });
  if (PLAIN_TEXT_SECRET_EXTENSIONS.has(extension)) literals.push(text);
  return { literals, prose: [], parser: 'none' };
}

/**
 * The four places a credential-shaped string is legitimately part of a
 * delivered schema. Anywhere else it is a leak.
 *
 * The fourth is plan-718's: a `rv-connect-config/1.0` file may carry a secret
 * REFERENCE — `{"$secretRef": "linie1.plc"}` — and a reference is a name, not a
 * credential. The allowance is deliberately for the `$secretRef` LEAF only: the
 * sibling value it replaces (`"Password": "hunter2"`) stays scanned, which is
 * what makes "a committed connect file may not contain a plaintext secret" a
 * mechanical rule rather than a review habit.
 *
 * The connect file's own path is not fixed — it is whatever a `connectRef`
 * names — so the match is on the `$secretRef` property name, not on a file name.
 */
export function isAllowedSecretSchemaPath(relativePath, propertyPath) {
  if (propertyPath[propertyPath.length - 1] === '$secretRef'
    && /(^|\/)connect\/[^/]+\.json$/i.test(String(relativePath).replace(/\\/g, '/'))) {
    return true;
  }
  return relativePath === 'connect/project-config.json'
    && propertyPath.length === 2
    && propertyPath[0] === 'Diagnosis'
    && propertyPath[1] === 'RequestyApiKey'
    || relativePath === 'connect/project-config.json'
    && propertyPath.length === 3
    && propertyPath[0] === 'Agents'
    && propertyPath[1] === 'DeliveredApiKeys'
    && typeof propertyPath[2] === 'string'
    && propertyPath[2].length > 0
    || relativePath === 'realvirtual-web/public/settings.json'
    && propertyPath.length === 1
    && propertyPath[0] === 'connectLicensePrefill';
}

//! Flattens a parsed JSON value to its string leaves, skipping allowed schema paths.
export function collectJsonStringValues(value, relativePath, propertyPath = [], values = []) {
  if (typeof value === 'string') {
    if (!isAllowedSecretSchemaPath(relativePath, propertyPath)) values.push(value);
    return values;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectJsonStringValues(item, relativePath, [...propertyPath, index], values));
    return values;
  }
  if (value && typeof value === 'object') {
    Object.entries(value).forEach(([key, item]) => collectJsonStringValues(item, relativePath, [...propertyPath, key], values));
  }
  return values;
}

//! The literal strings worth scanning in one file: JSON leaves, or source-code literals.
//! Kept for callers that only want the values; {@link secretScanParts} also returns the prose.
export function secretScanValues(text, relativePath, extension, options = {}) {
  return secretScanParts(text, relativePath, extension, options).literals;
}

function shannonEntropy(value) {
  const counts = new Map();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

function isSubresourceIntegrityLiteral(value) {
  const match = SUBRESOURCE_INTEGRITY_LITERAL.exec(value);
  if (!match) return false;
  const expectedBytes = { sha256: 32, sha384: 48, sha512: 64 }[match[1]];
  const decoded = Buffer.from(match[2], 'base64');
  return decoded.length === expectedBytes && decoded.toString('base64') === match[2];
}

//! Longest unbroken run inside a separator-delimited fragment still read as a word, not a token.
//! Calibrated against real customer deliveries: engineering identifiers peak near 17 characters
//! per segment, while every token format keeps a random run of 33+ even behind a prefix.
//!
//! Raised 24 -> 30 after the contract-test identifiers of the share backend
//! (`myShares_DeleteRemovesAndReturns410`, `upload_CrossOwnerConfirmOrDelete_403`) aborted every
//! customer delivery: their CamelCase middle runs 25-26 characters. The value stays below the 33
//! this comment already calibrates for real tokens, so the band that only ever held false
//! positives is what got given up — nothing a token format reaches.
//!
//! Treating a CamelCase boundary as a separator was considered and rejected: a random mixed-case
//! token is *made* of case changes and would have been excused by it.
const MAX_IDENTIFIER_SEGMENT = 30;

//! True for `_`/`-` separated compound identifiers — machine designations, drawing numbers, signal
//! and file names — which only reach the 32-character fragment length by joining short words.
//! A fragment with no separator, or with one long dense run, is never excused: that is what a real
//! secret looks like even when it carries an `sk_live_`-style prefix.
function isSeparatedIdentifier(fragment) {
  const segments = fragment.split(/[_-]+/).filter(Boolean);
  if (segments.length < 2) return false;
  return segments.every((segment) => segment.length < MAX_IDENTIFIER_SEGMENT);
}

//! True when a string carries a fragment that looks generated rather than written.
export function containsHighEntropyFragment(value) {
  if (HEX_DIGEST_LITERAL.test(value) || isSubresourceIntegrityLiteral(value)) return false;
  HIGH_ENTROPY_FRAGMENT.lastIndex = 0;
  for (const match of value.matchAll(HIGH_ENTROPY_FRAGMENT)) {
    const fragment = match[0];
    if (fragment.includes('/')) continue;
    if (isSeparatedIdentifier(fragment)) continue;
    const characterClasses = [/[a-z]/, /[A-Z]/, /[0-9]/]
      .filter((pattern) => pattern.test(fragment)).length;
    if (characterClasses >= 3 && shannonEntropy(fragment) >= 3.5) return true;
  }
  return false;
}

//! True for an http(s) URL literal — long, dense, and never a credential by itself.
export function isHttpUrlLiteral(value) {
  return /^https?:\/\//i.test(value);
}

//! True for a test file, where fixture tokens are expected and not a leak.
export function isTestFile(relativePath) {
  const segments = relativePath.split('/');
  return segments.some((segment) => segment === 'test' || segment === 'tests' || segment === '__tests__')
    || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relativePath);
}

/**
 * Scans one already-read text file. Returns a human-readable violation message,
 * or `null` when the file is clean.
 *
 * Returning a message instead of throwing lets the delivery guard fold this
 * into its own single tree walk (links, sizes, foreign names) rather than
 * walking the workspace twice.
 */
export function secretContentViolation(relLower, extension, text, options = {}) {
  // `-{5}`, never five literal dashes: since plan-604 this file is itself delivered
  // and scanned, and a literal pattern made the guard report its own source.
  if (/-{5}BEGIN/.test(text)) return `PEM block found in ${relLower}.`;
  if ((options.patternsOnly ? COMPACT_JWS_IN_BUNDLE : COMPACT_JWS_FORMAT).test(text)) return `Compact JWS found in ${relLower}.`;
  // Compiled bundles contain dense vendor strings and can be very large. Scan their raw
  // text for the same secret formats, without the source parser or entropy heuristic.
  if (options.patternsOnly) {
    if (KNOWN_SECRET_FORMAT.test(text)) return `Token-like secret found outside an allowed schema path: ${relLower}.`;
    if (/RVC1-[A-Za-z0-9_-]+/.test(text)) return `CONNECT licence key found outside settings schema path: ${relLower}.`;
    return null;
  }
  const { literals, prose } = secretScanParts(text, relLower, extension, options);
  for (const value of prose) {
    if (KNOWN_SECRET_FORMAT.test(value)) {
      return `Token-like secret found in a comment or JSX text: ${relLower}.`;
    }
    if (/RVC1-[A-Za-z0-9_-]{8,}/.test(value)) {
      return `CONNECT licence key found in a comment or JSX text: ${relLower}.`;
    }
  }
  for (const value of literals) {
    if (KNOWN_SECRET_FORMAT.test(value)) {
      return `Token-like secret found outside an allowed schema path: ${relLower}.`;
    }
    if (/RVC1-[A-Za-z0-9_-]+/.test(value)) {
      return `CONNECT licence key found outside settings schema path: ${relLower}.`;
    }
    if (!isTestFile(relLower) && !isHttpUrlLiteral(value) && containsHighEntropyFragment(value)) {
      return `High-entropy string literal found in ${relLower}.`;
    }
  }
  return null;
}

// ─── Secrets as references (plan-718 §2.3 / F3) ─────────────────────────

/**
 * Property names whose VALUE is a credential.
 *
 * The one home for this list, for the reason the whole module exists: a second
 * copy in `validate-project.mjs` would drift, and the copies would each look
 * reasonable. Matched case-insensitively on the leaf property name only —
 * `Interfaces[0].Settings.Password`, not a path.
 *
 * Deliberately short and about VALUES, not about names in general:
 * `KeyFile`/`Keyword`/`Monkey` must not trip it, so the match is on the whole
 * name or on a `…Password`/`…Token`/`…Secret`/`…ApiKey` suffix.
 */
export const CREDENTIAL_PROPERTY_NAMES = Object.freeze([
  'password', 'passwd', 'pwd', 'passphrase', 'token', 'secret', 'apikey', 'api_key',
  'accesskey', 'privatekey', 'clientsecret', 'credential',
]);

//! True when a property NAME says its value is a credential.
export function isCredentialPropertyName(name) {
  const lower = String(name ?? '').toLowerCase().replace(/[^a-z_]/g, '');
  return CREDENTIAL_PROPERTY_NAMES.some(n => lower === n || lower.endsWith(n));
}

/**
 * True when a value is a REFERENCE to a secret rather than the secret itself.
 *
 * The two accepted forms of plan-718 §2.3 — `{"$secretRef": "linie1.plc"}` and
 * `"${env:RV_LINIE1_PLC}"` — plus the empty string, which configures nothing and
 * therefore leaks nothing.
 */
export function isSecretReferenceValue(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') {
    return value.trim() === '' || /^\$\{env:[^}]+\}$/.test(value.trim());
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return typeof value.$secretRef === 'string' && value.$secretRef.trim() !== '';
  }
  return false;
}

/**
 * Every `$secretRef` key a parsed connect config names, in document order.
 *
 * Feeds the collision warning: secret keys are one flat namespace, so two
 * different connect files reaching for `plc.password` are either sharing on
 * purpose or colliding by accident, and only the author can tell which.
 */
export function collectSecretRefKeys(value, keys = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectSecretRefKeys(item, keys);
    return keys;
  }
  if (value && typeof value === 'object') {
    if (typeof value.$secretRef === 'string' && value.$secretRef.trim() !== '') {
      keys.push(value.$secretRef.trim());
    }
    for (const item of Object.values(value)) collectSecretRefKeys(item, keys);
  }
  return keys;
}

/**
 * Credential-named properties carrying a plaintext value, as `path` strings.
 *
 * A hard failure for a committed connect file (F3): the file travels — git, a
 * zip, a customer delivery — and a password in it is an incident, not a lint
 * warning. Entropy heuristics do not help here; `"Password": "hunter2"` is low
 * entropy and every bit as leaked, which is why the rule is about the property
 * NAME and the SHAPE of its value.
 */
export function plaintextSecretPaths(value, path = [], out = []) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => plaintextSecretPaths(item, [...path, index], out));
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (isCredentialPropertyName(key) && !isSecretReferenceValue(item)) {
        out.push([...path, key].join('.'));
        continue;
      }
      plaintextSecretPaths(item, [...path, key], out);
    }
  }
  return out;
}

// ─── Secret VALUES in operator-owned registers (plan-434 §2.3) ───────────

/**
 * A CONNECT licence key as the gateway actually issues them.
 *
 * The pattern lived as a literal inside `_workspace-lib.mjs`'s
 * `assertDeliveryFields`. The customer register (`_rv-customers.mjs`) has to
 * recognise the very same shape to refuse a key that was typed into the
 * register instead of the secrets file — and two independently maintained
 * copies of a secret pattern is exactly the drift this module exists to
 * prevent, so the definition moved here and both callers import it.
 */
export const CONNECT_LICENSE_KEY_PATTERN = /^LIC(-[A-Z0-9]{4}){3}$/i;

/**
 * A bare UUID. Not a secret by itself — but it *is* the shape the Requesty /
 * Scaleway inference keys carry, and `containsHighEntropyFragment` deliberately
 * excuses it (five short `-`-separated segments read as a compound identifier).
 * So a register value has to be judged by this rule too, or the one API key
 * format actually in use here would sail straight through.
 */
const UUID_SHAPED_SECRET = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * True when a *value* looks like a credential rather than a description.
 *
 * Used on operator-owned metadata (the customer register), never on delivered
 * content — {@link secretContentViolation} is the rule for that, and it stays
 * unchanged. The question here is narrower and stricter: "did somebody paste a
 * key where only a reference belongs?".
 */
export function looksLikeSecretValue(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (CONNECT_LICENSE_KEY_PATTERN.test(trimmed)) return true;
  if (KNOWN_SECRET_FORMAT.test(trimmed)) return true;
  if (COMPACT_JWS_FORMAT.test(trimmed)) return true;
  if (UUID_SHAPED_SECRET.test(trimmed)) return true;
  if (/^RVC1-[A-Za-z0-9_-]+$/.test(trimmed)) return true;
  return !isHttpUrlLiteral(trimmed) && containsHighEntropyFragment(trimmed);
}

/**
 * Walks a tree and throws on the first secret found, by name or by content.
 *
 * Used where there is no other guard walk to fold into (the incoming tree of a
 * customer pull, an ad-hoc check). The delivery guard uses the two primitives
 * directly.
 */
export function assertNoSecrets(root, { skipDirs = ['.git', 'node_modules', 'dist'], loadTypeScript, warn = console.warn } = {}) {
  const skip = new Set(skipDirs.map((name) => name.toLowerCase()));
  // An incoming tree (customer pull) keeps working without the parser: it falls back to the
  // pre-679 reader with ONE warning. The delivery guard does not — see assertWorkspaceGuards.
  let warned = false;
  const scanOptions = {
    loadTypeScript,
    onFallback: (message) => { if (!warned) { warned = true; warn(`${message} Falling back to the quote-pairing reader.`); } },
  };
  walk(root, (absolute, rel, entry) => {
    if (entry.isDirectory()) return !skip.has(entry.name.toLowerCase());
    if (!entry.isFile()) return;
    if (isSecretPath(rel)) throw new Error(`Secret-bearing file is forbidden: ${rel}`);
    const lower = rel.toLowerCase();
    const ext = lower.slice(lower.lastIndexOf('.'));
    if (!SECRET_SCAN_EXTENSIONS.has(ext)) return;
    const violation = secretContentViolation(lower, ext, readFileSync(absolute, 'utf8'), scanOptions);
    if (violation) throw new Error(violation);
  });
}

// ─── Project discovery ───────────────────────────────────────────────────

/**
 * Every project key present under `<privateRoot>/projects/`, read from disk.
 *
 * This used to be a hardcoded four-element array in
 * `generate-customer-workspace.mjs` (B4). It fed the foreign-customer-name
 * guard, so the two projects missing from it (`festo`, `demo-realvirtual`)
 * were names the guard could not recognise — the one guard whose failure mode
 * is leaking one customer's material to another.
 *
 * A key is a directory carrying a `project.json`; anything else under
 * `projects/` is scratch and is ignored rather than reported, because the
 * guard's question is "which names are customer names", not "is this folder
 * well-formed".
 *
 * `{ kind: 'customer' }` narrows the answer to the folders that actually
 * declare themselves customer material (plan-434 §2.6). That is the form the
 * foreign-name guard wants: with every folder in the list, an internal
 * playground called `festo` or `new-project` reads as a foreign customer's name
 * and aborts a delivery over a fixture. Without the option the result is
 * unchanged, so existing callers keep their behaviour.
 */
export function knownProjectKeys(privateRoot, options = {}) {
  const projectsDir = join(privateRoot, 'projects');
  if (!existsSync(projectsDir)) return [];
  const keys = readdirSync(projectsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(projectsDir, name, 'project.json')))
    .sort();
  const wanted = options.kind;
  if (wanted === undefined) return keys;
  return keys.filter((name) => projectKindOf(projectsDir, name) === wanted);
}

/**
 * How a project folder declares itself (plan-434 §2.6).
 *
 * The register answers "which customers exist"; this answers the other half,
 * "what is this folder", and the two are not the same question — a folder can be
 * a customer project long before anybody wrote its register entry, and most
 * folders under `projects/` are neither.
 *
 *  - `library` — reusable documents, attached to projects rather than delivered as one.
 *  - `customer` — real customer material. Travels under an NDA, is delivered,
 *    and is the only kind the foreign-name guard has to defend.
 *  - `demo` — something we show publicly.
 *  - `internal` — test fixtures, scratch, spikes.
 *  - `examples` — published separately, outside all builds.
 */
export const PROJECT_KINDS = Object.freeze(['library', 'customer', 'demo', 'internal', 'examples']);

/** The examples publisher and all build channels use opposite sides of this boundary. */
export function isExamplesProject(manifest) {
  return manifest?.kind === 'examples';
}

/** Publication projects must never enter a build, even as a library. */
export function assertDistributable(manifest, channel) {
  if (isExamplesProject(manifest)) {
    throw new Error(`${channel}: project "${manifest.id ?? manifest.name}" declares kind "examples" and cannot be distributed.`);
  }
}

/** Snapshot publishers reconcile (and delete) everything under the project code. */
export function assertPublishTarget(manifest, channel) {
  assertDistributable(manifest, channel);
  const { code } = manifest;
  if (typeof code !== 'string') throw new Error(`${channel}: target code must be a string.`);
  const path = code.trim().replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
  if (path.split('/')[0] === 'examples' || posix.resolve('/', path).split('/')[1] === 'examples') {
    throw new Error(`${channel}: target prefix "examples" is reserved for examples publishing.`);
  }
}

/** Additional policy for the delivered publisher only. Unity exports predate kind. */
export function assertPartnerPublishTarget(manifest) {
  const { kind, code } = manifest;
  if (typeof code !== 'string' || !code.trim()) {
    throw new Error('Missing project code. Ask the operator to initialize this customer project before publishing.');
  }
  assertPublishTarget(manifest, 'publish:project');
  if (kind === 'customer') return;
  if (kind !== undefined && kind !== '') throw new Error('Only kind "customer" can be published by publish:project.');
  if (!/^[0-9a-f]{32}$/.test(code)) throw new Error('A project without kind requires a 32-character lowercase hex code.');
  console.warn('Project has no kind. Publishing as an existing customer project without changing its kind.');
}

//! True when a value is one of {@link PROJECT_KINDS}.
export function isProjectKind(value) {
  return typeof value === 'string' && PROJECT_KINDS.includes(value);
}

/**
 * The declared `kind` of one project folder, or `null` when it declares none.
 *
 * Unreadable and unmigrated manifests both yield `null` rather than a guess: the
 * one consumer that filters on this is the foreign-customer-name guard, and
 * "I could not tell" must never silently become "customer".
 */
export function projectKindOf(projectsDir, name) {
  const manifest = join(projectsDir, name, 'project.json');
  if (!existsSync(manifest)) return null;
  try {
    const kind = JSON.parse(readFileSync(manifest, 'utf8'))?.kind;
    return isProjectKind(kind) ? kind : null;
  } catch {
    return null;
  }
}

//! Size ceiling for a single delivered file that is not routed through Git LFS.
export const MAX_DELIVERY_FILE_BYTES = 90 * 1024 * 1024;

//! True when a path on disk exceeds the delivery size ceiling.
export function isOversizedDeliveryFile(absolutePath) {
  return statSync(absolutePath).size > MAX_DELIVERY_FILE_BYTES;
}

//! Bare filename of a path, normalised across separators. Convenience re-export shape.
export function fileNameOf(path) {
  return basename(path.replace(/\\/g, '/'));
}

// ─── Hosted deploy: the project folder verbatim (plan-759 F1) ────────────

/**
 * What a hosted deploy REMOVES from an otherwise byte-for-byte copy of the
 * project folder. Deliberately NOT {@link isDeniedProjectArtifactPath}: that
 * rule strips `project.json`, and the served project IS its manifest.
 *
 * Directory names, matched on every path segment.
 */
export const HOSTED_DEPLOY_DENIED_DIRS = Object.freeze([
  '.git', '.trash', '.cad-cache', 'node_modules',
]);

/**
 * File names, matched on the bare filename. Sources of the project plugin
 * and source maps never travel: the compiled bundle is the delivery form
 * and the source is realvirtual's. Editor leftovers (`*.bak`, `*.tmp`) and OS
 * noise are the D10 additions.
 */
export const HOSTED_DEPLOY_DENIED_FILES = Object.freeze([
  /\.bak$/i,
  /\.tmp$/i,
  /\.(?:tsx?|mts|cts|map)$/i,
  /^tsconfig.*\.json$/i,
  /^\.git(ignore|attributes|modules)$/i,
  /^\.DS_Store$/i,
  /^Thumbs\.db$/i,
]);

//! Files above this size are published with a warning (a hosted deploy carries
//! a 148 MB customer model on purpose; the 90 MB LFS ceiling is the git channel's).
export const HOSTED_DEPLOY_WARN_FILE_BYTES = 256 * 1024 * 1024;

/**
 * Parses a `.rvprojectignore` (gitignore-lite) into rules. Supported: comments,
 * blank lines, a trailing `/` meaning "directory", `*` as a segment glob. No
 * negation, no `**` — the template never used them and a reader that silently
 * ignored a `!rule` would ship the file the author tried to keep.
 */
export function parseProjectIgnoreRules(text) {
  const rules = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('!')) throw new Error(`.rvprojectignore: negation is not supported ("${line}")`);
    const dirOnly = line.endsWith('/');
    const body = (dirOnly ? line.slice(0, -1) : line).replace(/^\/+/, '');
    if (!body) continue;
    const anchored = body.includes('/');
    const re = new RegExp(`^${body.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`, 'i');
    rules.push({ source: line, re, dirOnly, anchored });
  }
  return rules;
}

//! Reads and parses `<projectDir>/.rvprojectignore`; `[]` when absent.
export function readProjectIgnoreRules(projectDir) {
  const path = join(projectDir, '.rvprojectignore');
  if (!existsSync(path)) return [];
  return parseProjectIgnoreRules(readFileSync(path, 'utf8'));
}

/**
 * The verdict for one path of a hosted deploy: `null` when it travels, else a
 * short reason. `isDir` says whether the path is a directory (directory-only
 * ignore rules then apply). Secrets first — that rule is never overridden.
 */
//! CAD source formats a hosted deploy keeps out of a project's top-level CAD/ folder.
const CAD_SOURCE_EXTENSIONS = /\.(step|stp|jt|iges|igs|x_t|x_b|sldprt|sldasm|prt|asm|catpart|catproduct|ipt|iam|3dxml|plmxml)$/i;

export function hostedDeployDenyReason(relPath, { isDir = false, ignoreRules = [] } = {}) {
  const posix = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '');
  if (isSecretPath(posix)) return 'secret';
  const segments = posix.split('/');
  const name = segments[segments.length - 1];
  const dirSegments = isDir ? segments : segments.slice(0, -1);
  if (dirSegments.some((s) => HOSTED_DEPLOY_DENIED_DIRS.includes(s))) return 'denied-dir';
  if (!isDir && HOSTED_DEPLOY_DENIED_FILES.some((re) => re.test(name))) return 'denied-file';
  // The top-level CAD/ folder holds the original STEP/JT sources the editor
  // converted into the project's GLBs; the served viewer never reads them, and
  // they would be the one unencrypted copy next to a password-protected model.
  // GLB documents kept in that folder still travel — only the source formats stay.
  if (!isDir && dirSegments.length > 0 && dirSegments[0].toLowerCase() === 'cad'
      && CAD_SOURCE_EXTENSIONS.test(name)) return 'cad-source';
  // The publish/embed artefact rule (RAG working data, CONNECT gateway config
  // with API keys, `*.key`, derived JSON) applies unchanged — EXCEPT for the
  // manifest, which that rule strips and a served project cannot live without.
  if (name.toLowerCase() !== 'project.json' && isDeniedProjectArtifactPath(posix)) return 'artifact';
  return projectIgnoreReason(posix, { isDir, ignoreRules });
}

/**
 * The `.rvprojectignore` verdict for one project-relative path: `null` when no
 * rule matches, else `ignore:<rule>`. The one matcher for every channel that
 * ships a project folder: hosted deploy, demo and the customer delivery.
 */
export function projectIgnoreReason(relPath, { isDir = false, ignoreRules = [] } = {}) {
  const posix = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = posix.split('/');
  const dirSegments = isDir ? segments : segments.slice(0, -1);
  for (const rule of ignoreRules) {
    if (rule.anchored) {
      if (rule.re.test(posix) || (rule.dirOnly ? false : rule.re.test(posix))) return `ignore:${rule.source}`;
      if (dirSegments.length > 0 && rule.re.test(dirSegments.join('/'))) return `ignore:${rule.source}`;
      continue;
    }
    if (rule.dirOnly) {
      if (dirSegments.some((s) => rule.re.test(s))) return `ignore:${rule.source}`;
    } else if (segments.some((s) => rule.re.test(s))) {
      return `ignore:${rule.source}`;
    }
  }
  return null;
}

//! True when a hosted deploy must not publish `relPath`.
export function isHostedDeployDenied(relPath, opts = {}) {
  return hostedDeployDenyReason(relPath, opts) !== null;
}
