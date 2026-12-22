// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

export interface NvlTelegramList {
  name: string;
  listId?: number;
  direction: 'Receive' | 'Send';
  telegramsReceived?: number;
  telegramsSent?: number;
  completeImages?: number;
  layoutMismatches?: number;
  lastCompleteAgeMs?: number;
}

export interface NvlTelegramDetails {
  lists: NvlTelegramList[];
  lastSender?: string;
  foreignTelegrams?: number;
  foreignListIds: number[];
  invalidDatagrams?: number;
}

/** Parse gateway JSON here, keeping protocol diagnostics out of the eager store graph. */
export function parseNvlTelegramDetails(value: unknown): NvlTelegramDetails | undefined {
  const record = (v: unknown): Record<string, unknown> | undefined =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
  const count = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
  const text = (v: unknown): string | undefined => typeof v === 'string' && v.trim() ? v : undefined;
  const raw = record(value);
  if (!raw || (raw.framing !== undefined && raw.framing !== 'CodesysNvl') || !Array.isArray(raw.lists)) return undefined;

  const lists: NvlTelegramList[] = [];
  for (const item of raw.lists) {
    const list = record(item);
    if (!list || (list.direction !== 'Receive' && list.direction !== 'Send')) continue;
    lists.push({
      name: text(list.name) ?? 'NVL list',
      listId: count(list.listId),
      direction: list.direction,
      telegramsReceived: count(list.telegramsReceived),
      telegramsSent: count(list.telegramsSent),
      completeImages: count(list.completeImages),
      layoutMismatches: count(list.layoutMismatches),
      lastCompleteAgeMs: typeof list.lastCompleteAgeMs === 'number' && Number.isFinite(list.lastCompleteAgeMs) && list.lastCompleteAgeMs >= 0
        ? list.lastCompleteAgeMs : undefined,
    });
  }
  const foreignListIds: number[] = [];
  if (Array.isArray(raw.foreignLists)) {
    for (const item of raw.foreignLists) {
      const id = count(record(item)?.listId);
      if (id !== undefined && !foreignListIds.includes(id)) foreignListIds.push(id);
    }
  }
  return {
    lists,
    lastSender: text(raw.lastSender),
    foreignTelegrams: count(raw.foreignTelegrams),
    foreignListIds,
    invalidDatagrams: count(raw.invalidDatagrams),
  };
}
