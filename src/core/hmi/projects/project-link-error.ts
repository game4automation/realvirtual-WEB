// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { MainBootRuntime } from '../../../main';
import type { LinkChoice } from '../../project/rv-project-link-error';

/** The card lists at most this many choices, then "… (N)" (plan-2677 F5). */
export const MAX_LINK_CHOICES = 20;

/**
 * The address of a choice on this page: its `project`/`doc` replace the link's, every other
 * parameter (`fresh`, `source`, `mode`, …) is kept.
 */
export function choiceHref(choice: Pick<LinkChoice, 'href'>, search: string): string {
  const next = new URLSearchParams(choice.href.replace(/^\?/, ''));
  for (const [key, value] of new URLSearchParams(search)) {
    if (key !== 'project' && key !== 'doc' && !next.has(key)) next.append(key, value);
  }
  return `?${next}`;
}

type CardRuntime = Pick<MainBootRuntime, 'showLoadingError' | 'hideLoadingError' | 'hideLoadingOverlay'
  | 'loadingRetryBtn' | 'loadingReloadBtn'> & Partial<Pick<MainBootRuntime, 'loadingErrorDetail'>>;

/** Reuse the splash error card, keeping the failure visible until the user acts. */
export function showProjectLinkError(
  error: unknown,
  runtime: CardRuntime,
  openOverview: () => void,
  search: string = typeof location === 'undefined' ? '' : location.search,
): void {
  const previous = { text: runtime.loadingRetryBtn.textContent, click: runtime.loadingRetryBtn.onclick, hidden: runtime.loadingReloadBtn.hidden };
  runtime.showLoadingError(error instanceof Error ? error.message : String(error));
  const choices = (error as { choices?: readonly LinkChoice[] } | null)?.choices;
  // `showLoadingError` sets the detail's text, which also removes the list of an earlier card.
  if (runtime.loadingErrorDetail && choices?.length) {
    renderChoices(runtime.loadingErrorDetail, choices, (error as { choicesTitle?: string }).choicesTitle ?? '', search);
  }
  runtime.loadingRetryBtn.textContent = 'Open project overview';
  runtime.loadingReloadBtn.hidden = true;
  runtime.loadingRetryBtn.onclick = () => {
    runtime.loadingRetryBtn.textContent = previous.text;
    runtime.loadingRetryBtn.onclick = previous.click;
    runtime.loadingReloadBtn.hidden = previous.hidden;
    runtime.hideLoadingError();
    runtime.hideLoadingOverlay();
    openOverview();
  };
}

/** Plain DOM in the existing card: a title line, then links separated by " · ". */
function renderChoices(detail: HTMLElement, choices: readonly LinkChoice[], title: string, search: string): void {
  const doc = detail.ownerDocument;
  const box = doc.createElement('div');
  box.className = 'loader-error-choices';
  box.style.marginTop = '10px';
  if (title) {
    const head = doc.createElement('div');
    head.textContent = title;
    box.appendChild(head);
  }
  choices.slice(0, MAX_LINK_CHOICES).forEach((choice, i) => {
    if (i > 0) box.appendChild(doc.createTextNode(' · '));
    const link = doc.createElement('a');
    link.href = choiceHref(choice, search);
    link.textContent = choice.label;
    link.style.color = '#ccc';
    box.appendChild(link);
  });
  if (choices.length > MAX_LINK_CHOICES) box.appendChild(doc.createTextNode(` · … (${choices.length})`));
  detail.appendChild(box);
}
