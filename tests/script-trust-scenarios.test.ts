// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2346 section 9.1, browser scenario inventory.
 *
 * Existing behavioral coverage (retain these tests rather than copying them):
 * a/e: script-consent-dialog.test.tsx, "runs verified same-origin bytes";
 *      foreign-model-url-trust.node.test.ts, hosted project subpaths.
 * b: share-scripts-run.test.ts, real share boot into a baked viewer + QuickJS.
 * b': live-attach-untrusted-scripts.test.ts, "manual share connection" (all
 *     three choices); script-consent-async-start.test.ts, Stop blocks restarts.
 * c: live-attach-untrusted-scripts.test.ts, "connected load asks even with
 *    Always saved" (Run and Don't run, signal writes and connection retained).
 * c': commissioning-trust-activation.test.ts, "re-activating CONNECT cannot
 *     stream an untrusted on-screen model".
 * d: script-consent-dialog.test.tsx, "does not start foreign bytes under
 *    ?scripts until Run, including after Ask again".
 * d-always: script-consent-dialog.test.tsx, "remembers Always for just that
 *           origin, lists its date and removes it".
 * d': foreign-project-consent-identity.test.ts (copied manifest id cannot
 *     authorize native imports); foreign-model-url-trust.node.test.ts
 *     (actual backend document HTTP origin).
 * d'': foreign-model-url-trust.node.test.ts, actual HTTP redirects, including
 *      redirects that finish at the requested origin.
 * f: script-consent-dialog.test.tsx, absent host; rv-project-code-consent.test.ts,
 *    blocked storage/session mirror; load-trust-race.test.ts, live grants with
 *    blocked storage or missing digest apply only to the current load.
 * g: script-consent-dialog.test.tsx, web_status exposes only consentOpen;
 *    the registry/source inventory below guards the command and tool surfaces.
 * h: foreign-model-placement-trust.test.ts (recursive/delayed placements and
 *    reused bakes); script-consent-dialog.test.tsx (origin-specific questions).
 * i: foreign-model-url-trust.node.test.ts, real HTTP digest/reload/revocation;
 *    commissioning-trust-activation.test.ts, share boot never reads grants.
 * j: rv-scene-transient.test.ts, foreign URL editing never autosaves and Save
 *    into project as creates the owned document.
 * k: script-consent-dialog.test.tsx, all modes and Tab/Escape/Enter behavior.
 *
 * Integrated d/e executions now live in script-trust-boot.node.test.ts: a test-owned
 * Vite server and Chromium drive openModelUrl / project boot against the Node HTTP
 * server, including encrypted placement bytes and edited draft resume. There is
 * no persistent browser-command bridge and no change to vite.config.ts.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  byteOriginOf, carryByteOrigin, classifyByteOrigin, markLocalInputBytes, parserByteOrigin,
  restoreCodeOrigin, trustedCodeOrigin,
} from '../src/core/engine/rv-script-trust';
import { digestOfBytes } from '../src/core/share/rv-share-trust-store';
import { encodeByteGlb } from './helpers/native-byte-glb';
import { answerCodeConsent, pendingCodeConsent, registerCodeConsentHost } from '../src/core/project/rv-code-consent';
import { loadRuntimeScript } from '../src/core/rv-script-runtime-loader';
import { runtimeScriptConsentFor, _resetProjectCodeConsentForTests } from '../src/core/project/rv-project-code-consent';
import { resumeBodyOrigin } from '../src/core/hmi/scene/rv-scene-draft-origin';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { ensureQueryCommandsRegistered } from '../src/core/hmi/query-commands';
import { ensureDocumentCommandsRegistered } from '../src/core/hmi/document-commands';
import { ensureShareCommandsRegistered } from '../src/core/share/share-commands';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { McpBridgePlugin } from '../src/plugins/mcp-bridge-plugin';
import { generateToolSchemasMulti } from '../src/core/engine/rv-mcp-tools';

// Raw imports inventory lazy command bodies without activating editor features,
// connecting to a controller, or executing any document-changing command.
const commandSources = import.meta.glob<string>([
  '../src/**/*command*.ts',
  '../src/**/*command*.tsx',
  '../src/plugins/mcp-bridge/rv-mcp-*.ts',
  '../src/plugins/mcp-bridge-plugin.ts',
  '../src/core/hmi/rv-mcp-dialog-policy.ts',
], { query: '?raw', import: 'default', eager: true });

// OPEN review R1 #4: runSceneQuery uses new Function in the page context and
// can write localStorage consent. This direct-API inventory does not close
// that pre-existing path; its policy/repair decision belongs to Thomas.
const consentOrTrustWriter = /\b(?:answerCodeConsent|answerProjectCodeConsent|setCodeConsent|setProjectCodeConsent|resetCodeConsent|resetProjectCodeConsent|setTrustedCodeSources|recordTrustedGlbCode|setAllowScripts|rememberShareTrust|allowCurrentModelLiveConnections|_setModelProvenance|setModelProvenance|markLocalInputBytes|registerLocalInputUrl|readLocalInput|carryByteOrigin|bindDraftSource|carryDraftOrigin|restoreCodeOrigin|bindCodeOpening|createDocumentUrl|setLiveAttachState|setUntrustedScriptsRunning|requestLiveAttach)\b/;
const approvalCapability = /(?:consent|trust|allowScripts|enableScripts|runScripts)/i;

describe('native modules in an otherwise verified project', () => {
  it('requires the foreign runtime sibling to be approved separately', async () => {
    const url = new URL('/p/codeB/model.glb', location.href).href;
    const buffer = encodeByteGlb({ asset: { version: '2.0' }, nodes: [] });
    const digest = await digestOfBytes(buffer);
    if (!digest) throw new Error('Missing fixture digest');
    const cached = new Blob([buffer]);
    restoreCodeOrigin(cached, { ...classifyByteOrigin(url), digest }, url);
    const opening = { manifest: byteOriginOf(cached), closed: false, releases: new Set<() => void>() };
    const documentOrigin = await parserByteOrigin(byteOriginOf(cached), { buffer, recoveredByRefetch: false }, url, opening);
    expect(trustedCodeOrigin(documentOrigin)).toBe(true);
    const foreign = 'https://origin-b.test';
    const code = new TextEncoder().encode('export default {}').buffer;
    carryByteOrigin(code, classifyByteOrigin(foreign + '/a.js'));
    _resetProjectCodeConsentForTests();
    const off = registerCodeConsentHost('project');
    let imports = 0;
    try {
      const request = loadRuntimeScript('a.ts', {
        source: { opening, documentOrigin, readBytes: async () => code,
          projectIdentity: { projectId: 'fixture', projectName: 'Fixture', sourceOrigin: location.origin } },
        consent: ctx => runtimeScriptConsentFor(ctx.projectIdentity, ctx.scriptRef, ctx.verifiedOrigin, ctx.opening),
        importer: async () => { imports++; return { default: {} }; },
      });
      await vi.waitFor(() => expect(pendingCodeConsent()).toMatchObject({
        kind: 'project', projectId: 'project:unknown:fixture',
      }));
      expect(imports).toBe(0);
      answerCodeConsent(pendingCodeConsent()!.id, true);
      expect(await request).not.toBeNull();
      expect(imports).toBe(1);
    } finally { off(); _resetProjectCodeConsentForTests(); }
  });
});

describe('stored bodies need evidence from the original opening', () => {
  it('does not turn a drop or import under a known document id into trusted HTTP code', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    await resumeBodyOrigin('draft/fixture', { glb: bytes, revision: 'new', target: 'opfs' },
      bytes.buffer, 'fixture', 'rvproject:fixture.glb', markLocalInputBytes);
    const origin = byteOriginOf(bytes.buffer);
    expect(origin.originClass).toBe('local-input');
    expect(trustedCodeOrigin(origin)).toBe(false);
  });
});

describe('script trust scenarios: g, consent has no command or MCP answer', () => {
  it('inventories command implementations and MCP entry points for consent/trust writers', () => {
    const sources = Object.entries(commandSources);
    expect(sources.length, 'the command source inventory must not be empty').toBeGreaterThan(40);
    const offenders = sources.flatMap(([file, source]) => {
      // Ignore explanatory comments; retain imports as well as calls, so an
      // aliased import of an approval API is caught too.
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|\n)\s*\/\/[^\r\n]*/g, '$1');
      const writer = code.match(consentOrTrustWriter)?.[0];
      return writer ? [`${file}: ${writer}`] : [];
    });
    expect(offenders).toEqual([]);
  });

  it('has no approval command or approval argument in the registered descriptors and MCP tools', () => {
    const registry = new CommandRegistry();
    ensureEditorCommandsRegistered(registry);
    ensureQueryCommandsRegistered(registry);
    ensureDocumentCommandsRegistered(registry);
    ensureShareCommandsRegistered(registry);
    ensureSimCommandsRegistered(registry);
    const descriptors = registry.list();
    expect(descriptors.length).toBeGreaterThan(40);
    for (const descriptor of descriptors) {
      if (descriptor.id === 'codeConsent.trustedSources') {
        // plan-2559 permits exactly this argument-free READ; the source writer
        // inventory above still rejects the setting setter in any command.
        expect(descriptor).toMatchObject({ readOnly: true, macro: false, argsSchema: {} });
      } else expect(descriptor.id, descriptor.id).not.toMatch(approvalCapability);
      for (const arg of Object.keys(descriptor.argsSchema)) {
        expect(arg, `${descriptor.id}.${arg}`).not.toMatch(approvalCapability);
      }
    }
    const bridge = new McpBridgePlugin();
    const tools = generateToolSchemasMulti(bridge.mcpToolInstances);
    expect(tools.length).toBeGreaterThan(40);
    for (const tool of tools) {
      expect(tool.name, tool.name).not.toMatch(approvalCapability);
      for (const arg of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(arg, `${tool.name}.${arg}`).not.toMatch(approvalCapability);
      }
    }
  });

  it('the source guard catches direct and aliased approvals independently of command names', () => {
    for (const writer of ['markLocalInputBytes', 'registerLocalInputUrl', 'readLocalInput', 'carryByteOrigin',
      'bindDraftSource', 'carryDraftOrigin', 'restoreCodeOrigin', 'bindCodeOpening', 'createDocumentUrl',
      'setLiveAttachState', 'setUntrustedScriptsRunning', 'requestLiveAttach', 'setTrustedCodeSources', 'recordTrustedGlbCode']) {
      expect(`import { ${writer} as write } from "./core";`).toMatch(consentOrTrustWriter);
    }
    expect('viewer.setAllowScripts(true)').toMatch(consentOrTrustWriter);
    expect('viewer.allowCurrentModelLiveConnections()').toMatch(consentOrTrustWriter);
    expect('import { answerCodeConsent as accept } from "./consent"; accept(1, true);')
      .toMatch(consentOrTrustWriter);
    expect('import { rememberShareTrust as allow } from "./trust"; allow(key, digest);')
      .toMatch(consentOrTrustWriter);
  });
});
