// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2852 P1b B — source guards of the session file verbs (the behaviour is in `session-glb-commands.test.ts`).
 *
 *  - tier-boundary 5/6/7: open descriptors, lazy bodies, nothing private imported;
 *  - bake-picking 13 / documents-projects 4: one exporter (the editor's authored export), no own one;
 *  - documents-projects 7 + plugins 4/5/5a: a loaded file is never a project document, the profile layer
 *    is not touched by the verbs;
 *  - the direct callbacks that bypass the allowlist (Save, Download, Save as, Ctrl+S) ask the policy themselves.
 */

import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(path, 'utf8');
const PRIVATE = '../realvirtual-WebViewer-Private~/src/plugins/asset-editor';

describe('tier boundary', () => {
  it('the descriptors import no body and nothing private; no session module imports private code', () => {
    const descriptors = read('src/core/hmi/session-command-descriptors.ts');
    expect(descriptors).not.toMatch(/@rv-private|WebViewer-Private/);
    expect(descriptors).not.toMatch(/^import [^;]*session-(file|command-impl)/m);
    expect(descriptors).toMatch(/import\('\.\/session-command-impl'\)/);
    for (const source of ['session-command-impl', 'session-file', 'session-glb-kind']) {
      expect(read(`src/core/hmi/${source}.ts`), source).not.toMatch(/@rv-private|WebViewer-Private/);
    }
  });

  it('the bootstrap registers the descriptors in both command lists', () => {
    const bootstrap = read('src/plugins/mcp-bridge/rv-mcp-command-bootstrap.ts');
    expect(bootstrap.match(/ensureSessionCommandsRegistered\(\);/g)).toHaveLength(2);
  });
});

describe('one exporter, no second load path', () => {
  const session = read('src/core/hmi/session-file.ts');

  it('exports through the editor\'s authored export and the scene export only, references kept', () => {
    expect(session).toMatch(/downloadAssetGlb\(/);
    expect(session).toMatch(/exportSceneGlb\(\{ embedReferences: false \}\)/);
    expect(session).not.toMatch(/exportAssetGlb|GLTFExporter|objectToGlb|embedReferences: true/);
  });

  it('opens a file as a transient document and reloads the start document through the normal opener', () => {
    expect(session).toMatch(/openTransient\(/);
    expect(session).toMatch(/openDocument\(origin\.documentId/);
    expect(session).not.toMatch(/loadDocumentDraft|recoverDraft|draft\//i);
    expect(session).not.toMatch(/documentRow|adoptDocument|addDocument|writeManifest|localStorage|indexedDB/);
  });

  it('leaves the profile layer to its owner', () => {
    for (const source of ['session-file', 'session-command-impl']) {
      expect(read(`src/core/hmi/${source}.ts`), source).not.toMatch(/rv-app-profile|applyAppProfile/);
    }
  });
});

describe('direct callbacks ask the session policy themselves', () => {
  it('the one save choke point and the save verb', () => {
    const save = readFileSync('src/core/editor/rv-save-document.ts', 'latin1');
    expect(save).toMatch(/if \(isSessionOnly\(\)\) return \{ verb: 'blocked'/);
    expect(save).toMatch(/if \(isSessionOnly\(\)\) return \{ kind: 'blocked'/);
  });

  it('the GLB download fallback, the document seam and the card', () => {
    expect(read('src/core/hmi/scene/asset-glb-download.ts')).toMatch(/if \(isSessionOnly\(\)\) return false;/);
    expect(read('src/core/editor/active-document-view.ts')).toMatch(/save-as\|save-into\|download/);
    expect(read('src/core/hmi/scene/DocumentCard.tsx')).toMatch(/isSessionOnly\(\) && \/save-as\|save-into\|download\/\.test\(verb\.id\)/);
  });

  it.runIf(existsSync(`${PRIVATE}/editor-ui-wiring.ts`))('Ctrl+S and the editor card verb (Private)', () => {
    const wiring = read(`${PRIVATE}/editor-ui-wiring.ts`);
    expect(wiring.indexOf('if (isSessionOnly()) return;')).toBeGreaterThan(-1);
    expect(wiring.indexOf('if (isSessionOnly()) return;')).toBeLessThan(wiring.indexOf('void runSaveFlow({ viewer: host.viewer, doc: host.doc });'));
    expect(read(`${PRIVATE}/editor-document-view.ts`)).toMatch(/if \(isSessionOnly\(\)\) return; await downloadAssetGlbOrAsk/);
  });

  it('the import dialog routes a dropped document GLB through session.loadGlb, nothing else changes', () => {
    const tab = read('src/plugins/unified-import/import-file-tab.tsx');
    expect(tab).toMatch(/dropIsSessionDocument\(files\) \? loadDroppedSessionDocument\(files\[0\]\) : select\(files\)/);
  });
});
