// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export class RVMcpTabIdentity {
  /** plan-2400: public id CONNECT gave this page, and the proof for a reconnect. Memory only — never storage:
   *  a duplicated tab would inherit a stored proof and could take over the original's id. */
  private _tabId: string | null = null;
  private _resumeSecret: string | null = null;
  /** plan-2400: the first frame of a new connection carries `tabResume`; later frames never do. */
  private _resumePending = false;

  get tabId(): string | null { return this._tabId; }

  connectionOpened(): void {
    // plan-2400: the first frame of THIS connection offers the reconnect proof of this page, once.
    this._resumePending = true;
  }

  /** plan-2400: reconnect proof for the FIRST frame of a new connection, once; null afterwards or when none is known. */
  take(): { id: string; secret: string } | null {
    if (!this._resumePending) return null;
    this._resumePending = false;
    return this._tabId && this._resumeSecret ? { id: this._tabId, secret: this._resumeSecret } : null;
  }

  resumeField(): { tabResume?: { id: string; secret: string } } {
    const resume = this.take();
    return resume ? { tabResume: resume } : {};
  }

  updateFromStatus(status: { tabId?: unknown; resumeSecret?: unknown }): void {
    // plan-2400: a CONNECT with multi-tab support names this page; one without sends none of it and nothing changes.
    this._tabId = typeof status.tabId === 'string' && status.tabId ? status.tabId : null;
    this._resumeSecret = typeof status.resumeSecret === 'string' && status.resumeSecret ? status.resumeSecret : null;
  }
}
