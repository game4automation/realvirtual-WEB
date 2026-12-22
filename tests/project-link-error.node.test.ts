// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { choiceHref, showProjectLinkError } from '../src/core/hmi/projects/project-link-error';
import { linkChoiceHref, ProjectLinkError } from '../src/core/project/rv-project-link-error';

/** Just enough DOM for the card: elements with children, text nodes, href and textContent. */
interface FakeNode { tag: string; textContent: string; href?: string; style: Record<string, string>; children: FakeNode[] }
function fakeDetail() {
  const make = (tag: string, text = '') => {
    const node = { tag, textContent: text, style: {}, children: [] as FakeNode[], appendChild(n: FakeNode) { node.children.push(n); } };
    return node;
  };
  const doc = { createElement: (tag: string) => make(tag), createTextNode: (text: string) => make('#text', text) };
  return Object.assign(make('div'), { ownerDocument: doc });
}
const links = (detail: FakeNode) => detail.children[0]?.children.filter(n => n.tag === 'a') ?? [];
function runtimeWith(detail: ReturnType<typeof fakeDetail>) {
  return { showLoadingError: vi.fn(), hideLoadingError: vi.fn(), hideLoadingOverlay: vi.fn(),
    loadingRetryBtn: { textContent: 'Retry', onclick: null } as unknown as HTMLButtonElement,
    loadingReloadBtn: { hidden: false } as HTMLButtonElement,
    loadingErrorDetail: detail as unknown as HTMLDivElement };
}

it('9.2 lists at most 20 choices plus a counter and keeps every other parameter, fresh included', () => {
  const docs = Array.from({ length: 25 }, (_, i) => ({ label: `Doc ${i}`, href: linkChoiceHref('prj_development_lszgkvg', `doc_${i}`) }));
  const detail = fakeDetail();
  const runtime = runtimeWith(detail);
  const overview = vi.fn();
  showProjectLinkError(new ProjectLinkError('document-not-member', 'Document "x" is not in the selected project.', docs, 'Documents in this project:'),
    runtime, overview, '?project=prj_development_lszgkvg&doc=x&fresh=1&source=connect&mode=planner');
  const shown = links(detail);
  expect(shown).toHaveLength(20);
  expect(shown[0]).toMatchObject({ textContent: 'Doc 0', href: '?project=prj_development_lszgkvg&doc=doc_0&fresh=1&source=connect&mode=planner' });
  expect(detail.children[0]!.children[0]!.textContent).toBe('Documents in this project:');
  expect(detail.children[0]!.children.at(-1)!.textContent).toBe(' · … (25)');
  // The existing button stays: "Open project overview" still opens the overview.
  expect(runtime.loadingRetryBtn.textContent).toBe('Open project overview');
  runtime.loadingRetryBtn.onclick?.({} as PointerEvent);
  expect(overview).toHaveBeenCalledOnce();
});

it('9.2 a choice replaces project and doc and keeps the rest', () => {
  expect(choiceHref({ href: linkChoiceHref('prj_a') }, '?project=old&doc=gone&fresh=1')).toBe('?project=prj_a&fresh=1');
  expect(choiceHref({ href: linkChoiceHref('prj_a', 'doc_b') }, '')).toBe('?project=prj_a&doc=doc_b');
});

it('9.2 an error without choices renders no list', () => {
  const detail = fakeDetail();
  showProjectLinkError(new Error('Project "missing" was not found.'), runtimeWith(detail), vi.fn(), '?project=missing');
  expect(detail.children).toHaveLength(0);
});

it.each([
  'Project "missing" was not found.',
  'Document "foreign" is not in the selected project.',
  'Folder permission is missing for "development".',
  'CONNECT did not answer within 3000 ms.',
])('shows the existing error card with its reason and a working overview action: %s', message => {
  const retry = { textContent: 'Retry', onclick: null } as unknown as HTMLButtonElement;
  const reload = { hidden: false } as HTMLButtonElement;
  let errorVisible = false;
  const show = vi.fn(() => { errorVisible = true; });
  const clear = vi.fn(() => { errorVisible = false; });
  // main.ts deliberately refuses to finish the splash fade while an error card is visible.
  const hide = vi.fn(() => { expect(errorVisible).toBe(false); });
  const overview = vi.fn();
  const runtime = { showLoadingError: show, hideLoadingError: clear, hideLoadingOverlay: hide, loadingRetryBtn: retry, loadingReloadBtn: reload };
  showProjectLinkError(new Error(message), runtime, overview);
  expect(show).toHaveBeenCalledWith(message);
  expect(retry.textContent).toBe('Open project overview');
  expect(reload.hidden).toBe(true);
  expect(overview).not.toHaveBeenCalled();
  retry.onclick?.({} as PointerEvent);
  expect(clear).toHaveBeenCalledOnce();
  expect(hide).toHaveBeenCalledOnce();
  expect(overview).toHaveBeenCalledOnce();
  expect(retry.textContent).toBe('Retry');
  expect(reload.hidden).toBe(false);
  expect(retry.onclick).toBeNull();
});
