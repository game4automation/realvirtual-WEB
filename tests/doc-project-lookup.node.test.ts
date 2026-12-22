// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2589 (LOP #663): an unqualified `?doc=` is resolved over every readable project.
import { describe, expect, it } from 'vitest';
import {
  ambiguousDocumentError,
  decideDocProject,
  documentNotFoundError,
  lookupDocProject,
  shouldLookupDocProject,
  type DocProjectScanDeps,
  type DocProjectSource,
  type DocProjectSourceResult,
} from '../src/core/project/rv-doc-project-lookup';
import { ProjectLinkError } from '../src/core/project/rv-project-link-error';

// The ids of the measured case: the same document id in two projects.
const DOC = 'doc_untitled-2-glb-2_359y2m';
const ur10e = { projectId: 'prj_ur10e', name: 'UR10e Workcell', documentIds: [DOC, 'doc_other'] };
const fabrikam = { projectId: 'prj_fabrikam', name: 'fabrikam', documentIds: [DOC] };
const dev = { projectId: 'prj_development', name: 'Development', documentIds: ['doc_dev_only'] };
const lapsed = { projectId: 'prj_lapsed', name: 'Lapsed', reason: 'access' as const };

const ok = (...sources: DocProjectSource[]): DocProjectSourceResult => ({ sources, blocked: [] });

function deps(over: Partial<DocProjectScanDeps> = {}): DocProjectScanDeps {
  return {
    demo: async () => ok(),
    linked: async () => ok(),
    bundled: async () => ok(),
    root: async () => ok(),
    connect: async () => ok(),
    browser: () => ok(),
    ...over,
  };
}

describe('decideDocProject', () => {
  it('exactly one project lists the id -> unique', () => {
    expect(decideDocProject('doc_dev_only', [ur10e, fabrikam, dev]))
      .toEqual({ kind: 'unique', projectId: 'prj_development', name: 'Development', unchecked: [] });
  });

  it('two projects list the id -> ambiguous, both named, nothing chosen', () => {
    expect(decideDocProject(DOC, [ur10e, fabrikam, dev])).toEqual({ kind: 'ambiguous', projects: [
      { projectId: 'prj_ur10e', name: 'UR10e Workcell' },
      { projectId: 'prj_fabrikam', name: 'fabrikam' },
    ] });
  });

  it('one project id counts once, through the first source in opener order', () => {
    expect(decideDocProject('doc_dev_only', [dev, { ...dev, name: 'Development (bundled)' }]))
      .toMatchObject({ kind: 'unique', name: 'Development' });
    // The source the opener takes decides: a later copy listing the document cannot vouch for it.
    const openedWithout = { ...dev, documentIds: [] };
    expect(decideDocProject('doc_dev_only', [openedWithout, dev]).kind).toBe('none');
  });

  it('no project lists the id -> none, naming unread projects no other source could read', () => {
    const blocked = [lapsed, { projectId: 'prj_development', name: 'Development', reason: 'access' as const }, lapsed];
    expect(decideDocProject('doc_nowhere', [dev], blocked)).toEqual({ kind: 'none', blocked: [lapsed] });
  });

  it('a readable unique hit opens and reports the projects it could not check', () => {
    expect(decideDocProject('doc_dev_only', [dev], [lapsed]))
      .toEqual({ kind: 'unique', projectId: 'prj_development', name: 'Development', unchecked: [lapsed] });
  });
});

describe('lookupDocProject', () => {
  it('the restored project is no tie-breaker: a hit there AND elsewhere stays ambiguous', async () => {
    const result = await lookupDocProject(DOC, deps({ bundled: async () => ok(ur10e), connect: async () => ok(fabrikam) }));
    expect(result.kind).toBe('ambiguous');
  });

  it('merges every source and survives a failing one, naming it', async () => {
    const result = await lookupDocProject(DOC, deps({
      bundled: async () => ok(ur10e),
      connect: async () => { throw new Error('CONNECT down'); },
      linked: async () => ok(fabrikam),
    }));
    expect(result.kind).toBe('ambiguous');
    const none = await lookupDocProject('doc_nowhere', deps({ root: async () => { throw new Error('root unreachable'); } }));
    expect(none).toEqual({ kind: 'none', blocked: [{ projectId: '', name: 'the deploy root', reason: 'unreadable' }] });
    const single = await lookupDocProject('doc_dev_only', deps({
      browser: () => { throw new Error('storage blocked'); },
      connect: async () => ok(dev),
    }));
    expect(single).toEqual({ kind: 'unique', projectId: 'prj_development', name: 'Development', unchecked: [] });
  });

  it('opener order: the bundled demo before a linked copy, a linked folder before other bundled copies', async () => {
    const demo = { projectId: 'prj_sample', name: 'DemoRealvirtual', documentIds: ['doc_demo'] };
    const linkedDemoCopy = { ...demo, name: 'demo-realvirtual (folder)', documentIds: [] };
    expect(await lookupDocProject('doc_demo', deps({ demo: async () => ok(demo), linked: async () => ok(linkedDemoCopy) })))
      .toMatchObject({ kind: 'unique', projectId: 'prj_sample', name: 'DemoRealvirtual' });
    const linkedWithout = { ...dev, documentIds: [] };
    expect((await lookupDocProject('doc_dev_only', deps({ linked: async () => ok(linkedWithout), bundled: async () => ok(dev) }))).kind)
      .toBe('none');
  });

  it('a manifest that cannot be read is named, never skipped (documents-projects 1)', async () => {
    const result = await lookupDocProject('doc_nowhere', deps({
      linked: async () => ({ sources: [], blocked: [{ projectId: 'prj_broken', name: 'Broken', reason: 'unreadable' }, lapsed] }),
      connect: async () => ({ sources: [], blocked: [{ projectId: 'prj_slow', name: 'Slow cell', reason: 'unreadable' }] }),
    }));
    expect(result.kind).toBe('none');
    const message = documentNotFoundError('doc_nowhere', result.kind === 'none' ? result.blocked : []).message;
    expect(message).toContain('Folder access has lapsed for Lapsed');
    expect(message).toContain('The project.json of Broken, Slow cell could not be read.');
  });

  it('a CONNECT duplicate that answered in time keeps the link ambiguous next to an unfinished one', async () => {
    const result = await lookupDocProject(DOC, deps({
      bundled: async () => ok(ur10e),
      connect: async () => ({ sources: [fabrikam], blocked: [{ projectId: 'prj_late', name: 'Late', reason: 'unreadable' }] }),
    }));
    expect(result.kind).toBe('ambiguous');
  });
});

describe('shouldLookupDocProject', () => {
  const env = { hostedProject: false, connectEmbed: false, publicDemo: false, firebaseDemo: false };
  const q = (s: string) => new URLSearchParams(s);

  it('checks a legacy scene id across the demo and browser before choosing a project', async () => {
    const demo = { projectId: 'prj_sample', name: 'DemoRealvirtual', documentIds: [DOC] };
    const browser = { projectId: 'workspace-default', name: 'Browser project', documentIds: [DOC] };
    const id = shouldLookupDocProject(q(`?scene=${DOC}`), env);
    expect(id).toBe(DOC);
    const found = await lookupDocProject(id!, deps({ demo: async () => ok(demo), browser: () => ok(browser) }));
    expect(found).toEqual({ kind: 'ambiguous', projects: [
      { projectId: demo.projectId, name: demo.name }, { projectId: browser.projectId, name: browser.name },
    ] });
    expect(await lookupDocProject(id!, deps({ browser: () => ok(browser) })))
      .toMatchObject({ kind: 'unique', projectId: browser.projectId });
  });

  it('keeps scene precedence, explicit projects and special scene routes', () => {
    expect(shouldLookupDocProject(q('?scene=doc_a&doc=doc_b'), env)).toBe('doc_a');
    for (const search of ['?scene=doc_a&project=workspace-default', '?scene=doc_a&projectUrl=https://x/',
      '?scene=empty', '?scene=builtin:Demo.glb', '?scene=published:Demo', '?scene=doc_a&glb=s:1']) {
      expect(shouldLookupDocProject(q(search), env), search).toBeNull();
    }
  });

  it('scans only an unqualified ?doc= the document route will open', () => {
    expect(shouldLookupDocProject(q('?doc=doc_a&mode=hmi&mcpClaim=t&consent=decline'), env)).toBe('doc_a');
    for (const search of ['?doc=new&mode=editor', '?doc=doc_a&project=p', '?doc=doc_a&projectUrl=https://x/',
      '?doc=doc_a&scene=empty', '?doc=doc_a&glb=s:1', '?mode=hmi', '?doc=']) {
      expect(shouldLookupDocProject(q(search), env), search).toBeNull();
    }
  });

  it('never for a hosted project, the CONNECT embed, the public demo build or a Firebase demo', () => {
    for (const key of ['hostedProject', 'connectEmbed', 'publicDemo', 'firebaseDemo'] as const) {
      expect(shouldLookupDocProject(q('?doc=doc_a'), { ...env, [key]: true }), key).toBeNull();
    }
  });
});

describe('messages', () => {
  it('name the projects and the way out, in English', () => {
    const ambiguous = ambiguousDocumentError(DOC, [ur10e, fabrikam]);
    expect(ambiguous).toBeInstanceOf(ProjectLinkError);
    expect(ambiguous.reason).toBe('document-ambiguous');
    expect(ambiguous.message)
      .toContain('is in several projects: UR10e Workcell (?project=prj_ur10e), fabrikam (?project=prj_fabrikam)');
    const notFound = documentNotFoundError('doc_nowhere', [lapsed]);
    expect(notFound.reason).toBe('document-not-member');
    expect(notFound.message).toMatch(/not found in any linked project\. Folder access has lapsed for Lapsed/);
    expect(documentNotFoundError('doc_nowhere', []).message).toMatch(/Open the project overview/);
  });
});
