// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * projects-auto-open — the startup gate for the Projects dashboard
 * (plan-372 §2.12).
 *
 * The case that matters commercially is the last group: every delivered
 * customer build either sets `defaultModel` or runs kiosk-locked, and must keep
 * booting straight into its machine. A customer opening their HMI and landing
 * in a file browser would be a visible regression in every deployment at once.
 */

import { describe, it, expect } from 'vitest';
import { shouldAutoOpenProjects, startupProjectsAction, restoreFailureMessage } from '../src/core/hmi/projects/projects-auto-open';

const base = { search: '', defaultModel: null, modeLocked: false } as const;

describe('opens when the session asked for nothing', () => {
  it('opens on a bare start', () => {
    expect(shouldAutoOpenProjects({ ...base })).toBe(true);
  });

  it('ignores unrelated query parameters', () => {
    expect(shouldAutoOpenProjects({ ...base, search: '?mcpPort=5100&debug=1' })).toBe(true);
  });

  it('treats a blank routing parameter as absent', () => {
    expect(shouldAutoOpenProjects({ ...base, search: '?scene=' })).toBe(true);
    expect(shouldAutoOpenProjects({ ...base, defaultModel: '   ' })).toBe(true);
  });
});

describe('stays shut when the session already knows what to show', () => {
  it.each(['?project=demo', '?scene=abc', '?model=/models/x.glb', '?doc=doc_abc', '?doc=new&mode=editor'])('%s', (search) => {
    expect(shouldAutoOpenProjects({ ...base, search })).toBe(false);
  });

  it('?doc=new outranks force and a failed restore', () => {
    const search = '?doc=new&mode=editor';
    expect(shouldAutoOpenProjects({ ...base, search, force: true })).toBe(false);
    expect(shouldAutoOpenProjects({ ...base, search, restoreFailed: true })).toBe(false);
  });

  it('stays shut with a configured defaultModel', () => {
    expect(shouldAutoOpenProjects({ ...base, defaultModel: 'line.glb' })).toBe(false);
  });

  it('stays shut in a kiosk (mode locked)', () => {
    expect(shouldAutoOpenProjects({ ...base, modeLocked: true })).toBe(false);
  });
});

describe('the two config flags', () => {
  it('suppress wins over an otherwise-open session', () => {
    expect(shouldAutoOpenProjects({ ...base, suppress: true })).toBe(false);
  });

  it('force opens even with a defaultModel', () => {
    expect(shouldAutoOpenProjects({ ...base, defaultModel: 'line.glb', force: true })).toBe(true);
  });

  it('force opens even with routing parameters', () => {
    expect(shouldAutoOpenProjects({ ...base, search: '?scene=abc', force: true })).toBe(true);
  });

  it('suppress beats force — a contradictory config resolves to no window', () => {
    expect(shouldAutoOpenProjects({ ...base, suppress: true, force: true })).toBe(false);
  });

  it('a locked mode beats force — a kiosk is never talked into a browser', () => {
    expect(shouldAutoOpenProjects({ ...base, modeLocked: true, force: true })).toBe(false);
  });
});

describe('a failed boot-restore never covers a loaded document (plan-702 Punkt 3, revised)', () => {
  it('does not open when routing parameters name a document', () => {
    expect(shouldAutoOpenProjects({ ...base, search: '?scene=abc', restoreFailed: true })).toBe(false);
    expect(shouldAutoOpenProjects({ ...base, search: '?doc=doc_abc', restoreFailed: true })).toBe(false);
    expect(shouldAutoOpenProjects({ ...base, search: '?model=/models/x.glb', restoreFailed: true })).toBe(false);
  });

  it('does not open with a configured defaultModel', () => {
    expect(shouldAutoOpenProjects({ ...base, defaultModel: 'line.glb', restoreFailed: true })).toBe(false);
  });

  it('opens when nothing else was named', () => {
    expect(shouldAutoOpenProjects({ ...base, restoreFailed: true })).toBe(true);
  });

  it('startupProjectsAction: document named -> notice, nothing named -> project list', () => {
    expect(startupProjectsAction({ ...base, search: '?doc=doc_abc', restoreFailed: true })).toBe('notice');
    expect(startupProjectsAction({ ...base, defaultModel: 'a.glb', restoreFailed: true })).toBe('notice');
    expect(startupProjectsAction({ ...base, projectStartDocument: 'a.glb', restoreFailed: true })).toBe('notice');
    expect(startupProjectsAction({ ...base, restoreFailed: true })).toBe('open-list');
  });

  it('startupProjectsAction without a failure keeps the old verdicts', () => {
    expect(startupProjectsAction({ ...base })).toBe('open');
    expect(startupProjectsAction({ ...base, search: '?scene=abc' })).toBe('none');
  });

  it('startupProjectsAction: kiosk and suppress never get a notice with a browser action', () => {
    expect(startupProjectsAction({ ...base, modeLocked: true, restoreFailed: true })).toBe('none');
    expect(startupProjectsAction({ ...base, suppress: true, restoreFailed: true })).toBe('none');
  });

  it('startupProjectsAction: force still opens the dashboard (list on a failure)', () => {
    expect(startupProjectsAction({ ...base, search: '?scene=abc', force: true, restoreFailed: true })).toBe('open-list');
  });

  it('restoreFailureMessage names the project and says what to do, for both reasons', () => {
    const perm = restoreFailureMessage({ projectId: 'p1', projectName: 'Line A', reason: 'permission' });
    expect(perm).toContain('"Line A"');
    expect(perm).toContain('permission has expired');
    const gone = restoreFailureMessage({ projectId: 'p1', reason: 'unreadable' });
    expect(gone).toContain('"p1"');
    expect(gone).toContain('missing or unreadable');
  });

  it('a kiosk still never opens the browser', () => {
    expect(shouldAutoOpenProjects({ ...base, modeLocked: true, restoreFailed: true })).toBe(false);
  });

  it('suppress still wins', () => {
    expect(shouldAutoOpenProjects({ ...base, suppress: true, restoreFailed: true })).toBe(false);
  });
});

describe('delivered customer builds are unaffected', () => {
  it('a defaultModel deploy boots into its model', () => {
    expect(shouldAutoOpenProjects({
      search: '', defaultModel: 'customer-line.glb', modeLocked: false,
    })).toBe(false);
  });

  it('a kiosk deploy boots into its model', () => {
    expect(shouldAutoOpenProjects({
      search: '', defaultModel: null, modeLocked: true,
    })).toBe(false);
  });
});

// ─── The appliance shape (plan-721, review finding 13) ───────────────────

/**
 * `shouldAutoOpenProjects` needs no change for plan-721 — these are the
 * confirmation tests that say so, and they earn their place because the
 * appliance is the first deployment that has NO global `defaultModel` at all.
 * Before this plan, "no defaultModel" was the strongest signal that the session
 * had nothing to show, i.e. the dashboard's main reason to open; the box now
 * relies entirely on the kiosk lock to keep it shut.
 *
 * Decision 1 of the grill is what is at stake: the Projects dashboard is not an
 * operator surface on the box, not even as a hybrid. An appliance that opened a
 * file browser instead of its machine would be visible to every operator at
 * once.
 */
describe('the appliance serves ONE project and never the dashboard (plan-721)', () => {
  it('no global defaultModel + kiosk lock still keeps the dashboard shut', () => {
    // The exact delivered shape: `settings.json` carries `mode.lock` and no
    // `defaultModel`; the start document comes from `project.json` instead.
    expect(shouldAutoOpenProjects({
      search: '', defaultModel: null, modeLocked: true,
    })).toBe(false);
  });

  it('the served-project URL does not talk it open either', () => {
    expect(shouldAutoOpenProjects({
      search: '?projectUrl=/p/acme/', defaultModel: null, modeLocked: true,
    })).toBe(false);
  });

  it('and force cannot override the lock, however the config is generated', () => {
    expect(shouldAutoOpenProjects({
      search: '', defaultModel: null, modeLocked: true, force: true,
    })).toBe(false);
  });

  it('dropping the lock for commissioning is what re-opens it', () => {
    // The F5 escape hatch, stated positively: unlocking is a deliberate act,
    // and only then does the box behave like an authoring install.
    expect(shouldAutoOpenProjects({
      search: '', defaultModel: null, modeLocked: false,
    })).toBe(true);
  });
});

// ─── The project's own start document (plan-726 F3, §9.3) ───────────────

/**
 * The second suppressor, and why it had to exist.
 *
 * Before plan-726 the public demo carried `defaultModel` in `settings.json`,
 * and that field alone kept the dashboard shut. The demo now boots from its
 * `project.json` instead and ships NO global `defaultModel` at all — so on the
 * one deployment that must never greet a first-time visitor with a file
 * browser, the old signal is empty.
 *
 * `projectStartDocument` carries the same meaning ("the session already knows
 * what to show") and is therefore checked in the same place, with the same
 * precedence relative to `suppress`, `force`, `modeLocked` and `restoreFailed`.
 */
describe('the active project can say what to show (plan-726 F3)', () => {
  it('a project start document keeps the dashboard shut without any defaultModel', () => {
    // The delivered public-demo shape exactly: no global default, not locked.
    expect(shouldAutoOpenProjects({
      ...base, projectStartDocument: 'models/DemoRealvirtualWeb.glb',
    })).toBe(false);
  });

  it('neither signal present still opens — the old behaviour is untouched', () => {
    expect(shouldAutoOpenProjects({ ...base, projectStartDocument: null })).toBe(true);
    expect(shouldAutoOpenProjects({ ...base, projectStartDocument: undefined })).toBe(true);
  });

  it('treats a blank start document as absent, like defaultModel', () => {
    expect(shouldAutoOpenProjects({ ...base, projectStartDocument: '   ' })).toBe(true);
  });

  it('force still opens over it — the flag outranks both suppressors', () => {
    expect(shouldAutoOpenProjects({
      ...base, projectStartDocument: 'models/Line.glb', force: true,
    })).toBe(true);
  });

  it('suppress still wins over force', () => {
    expect(shouldAutoOpenProjects({
      ...base, projectStartDocument: 'models/Line.glb', suppress: true, force: true,
    })).toBe(false);
  });

  it('a kiosk is still never talked into the browser', () => {
    expect(shouldAutoOpenProjects({
      ...base, projectStartDocument: 'models/Line.glb', modeLocked: true, force: true,
    })).toBe(false);
  });

  it('a failed boot-restore does not open the dashboard over it either', () => {
    expect(shouldAutoOpenProjects({
      ...base, projectStartDocument: 'models/Line.glb', restoreFailed: true,
    })).toBe(false);
  });

  it('AutoOpenInputs stays additive — an old caller compiles and behaves the same', () => {
    // The field is optional; a caller that never learnt about it gets exactly
    // the pre-726 verdict.
    expect(shouldAutoOpenProjects({ search: '', defaultModel: null, modeLocked: false })).toBe(true);
    expect(shouldAutoOpenProjects({ search: '', defaultModel: 'x.glb', modeLocked: false })).toBe(false);
  });
});

// ─── Never over a restored model (plan-2578 fix 10, Thomas 2026-12-01) ──────

/**
 * Thomas: "Projects must NEVER pop up in front of a restored model." The bare
 * `/` reload that restored the last model from localStorage carried none of the
 * URL/config signals above, so the dashboard opened over it. The verdict now
 * waits for the boot's restore outcome and a restored document keeps it shut.
 */
describe('the restore outcome decides (plan-2578 fix 10)', () => {
  it('restore pending -> wait (no verdict, no open)', () => {
    expect(startupProjectsAction({ ...base, restorePending: true })).toBe('wait');
    expect(startupProjectsAction({ ...base, restorePending: true, force: true })).toBe('wait');
    expect(startupProjectsAction({ ...base, restorePending: true, restoreFailed: true })).toBe('wait');
  });

  it('restore succeeded on a bare start -> no open', () => {
    expect(shouldAutoOpenProjects({ ...base, restored: true })).toBe(false);
    expect(startupProjectsAction({ ...base, restored: true })).toBe('none');
  });

  it('a restored model beats projects.force', () => {
    expect(shouldAutoOpenProjects({ ...base, restored: true, force: true })).toBe(false);
  });

  it('a restored model with a failed project restore -> notice, never the dashboard', () => {
    expect(startupProjectsAction({ ...base, restored: true, restoreFailed: true })).toBe('notice');
  });

  it.each(['?doc=doc_abc', '?project=demo'])('deep link %s -> no open, restored or not', (search) => {
    expect(startupProjectsAction({ ...base, search })).toBe('none');
    expect(startupProjectsAction({ ...base, search, restored: true })).toBe('none');
  });

  it('truly empty (nothing restored) -> open, as before', () => {
    expect(startupProjectsAction({ ...base, restored: false, restorePending: false })).toBe('open');
    expect(startupProjectsAction({ ...base, restored: false, restoreFailed: true })).toBe('open-list');
  });
});

/**
 * Codex round 2, finding 2: a CONFIRMED empty start (the boot reported `empty`)
 * is not the same as no report (`unknown`). It outranks the configuration hints
 * — a CONNECT project with a configured start document but no active document
 * can unload the fallback and leave a blank viewer — while explicit routing,
 * the mode lock and `suppress` still win.
 */
describe('a confirmed empty start outranks stale configuration hints (plan-2578 fix 10)', () => {
  it('configured start document or defaultModel, nothing on screen -> open', () => {
    expect(startupProjectsAction({ ...base, projectStartDocument: 'models/Line.glb', emptyConfirmed: true })).toBe('open');
    expect(startupProjectsAction({ ...base, defaultModel: 'line.glb', emptyConfirmed: true })).toBe('open');
    expect(startupProjectsAction({ ...base, projectStartDocument: 'models/Line.glb', emptyConfirmed: true, restoreFailed: true })).toBe('open-list');
  });

  it('without a confirmation (unknown) the configuration hints keep it shut, as before', () => {
    expect(startupProjectsAction({ ...base, projectStartDocument: 'models/Line.glb' })).toBe('none');
    expect(startupProjectsAction({ ...base, defaultModel: 'line.glb', emptyConfirmed: false })).toBe('none');
  });

  it.each(['?doc=doc_abc', '?project=demo', '?scene=abc', '?model=/models/x.glb', '?doc=new'])('explicit routing %s still wins', (search) => {
    expect(startupProjectsAction({ ...base, search, emptyConfirmed: true })).toBe('none');
  });

  it('kiosk and suppress still win', () => {
    expect(startupProjectsAction({ ...base, projectStartDocument: 'a.glb', emptyConfirmed: true, modeLocked: true })).toBe('none');
    expect(startupProjectsAction({ ...base, defaultModel: 'a.glb', emptyConfirmed: true, suppress: true })).toBe('none');
  });

  it('pending still waits', () => {
    expect(startupProjectsAction({ ...base, emptyConfirmed: true, restorePending: true })).toBe('wait');
  });
});
it('keeps the dashboard closed for an empty editor without import', () => {
  expect(shouldAutoOpenProjects({ ...base, search: '?doc=new&mode=editor&import=0', force: true })).toBe(false);
});
