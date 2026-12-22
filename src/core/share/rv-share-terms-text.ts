// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Released wording of Part E (Thomas, 2026-11-09; 16.6/16.9 revised for e-mail and no download, 2026-11-09b), identical to https://realvirtual.io/en/terms/#part-e. Any change of the wording must bump SHARE_TERMS_VERSION in rv-share-session.ts (and the server's RV_SHARE_LIMIT_TERMS_VERSION) so users are asked again; the sha256 pin test enforces the bump.

import { SHARE_TERMS_VERSION } from './rv-share-session';

export interface ShareTermsSection {
  readonly id: string;
  readonly heading: string;
  readonly body: string;
}

export interface ShareTermsText {
  readonly version: string;
  readonly draft: boolean;
  readonly title: string;
  readonly sections: readonly ShareTermsSection[];
}

export const SHARE_TERMS_TEXT: ShareTermsText = {
  version: SHARE_TERMS_VERSION,
  draft: false,
  title: 'Part E: realvirtual Share (free service)',
  sections: [
    {
      id: '16.1',
      heading: 'Subject matter',
      body: 'Part E applies to the "realvirtual Share" service (the share function of realvirtual WEB, server share-api.realvirtual.io). It allows the End-User to store a 3D model (GLB file with metadata) on the Licensor\'s servers and create a link that opens the model in the viewer mode of realvirtual WEB. The service is a free offer for demonstration purposes.',
    },
    {
      id: '16.2',
      heading: 'Deliberate action',
      body: 'A model is uploaded only when the End-User explicitly triggers "Create link" in the share dialog after accepting these terms. Nothing is ever uploaded automatically. The Licensor records the version of these terms and the time of acceptance together with the share entry.',
    },
    {
      id: '16.3',
      heading: 'No availability, no SLA',
      body: 'The service is provided without any entitlement to availability, support, response times or data security. The Licensor may change, interrupt or discontinue the service, individual functions and limits (e.g. file size, count, daily caps) at any time with effect for the future. There is no service level agreement.',
    },
    {
      id: '16.4',
      heading: 'Warranty and liability',
      body: 'Section 10.1 (software provided free of charge) applies to realvirtual Share. The Licensor is therefore liable only for intent and gross negligence, for fraudulently concealed defects, for injury to life, body or health, and under the German Product Liability Act. There is otherwise no liability for loss of uploaded models; the End-User keeps the original file.',
    },
    {
      id: '16.5',
      heading: 'Retention and deletion',
      body: 'Each share is deleted automatically 30 days after upload; the period cannot be extended. The End-User can delete a share earlier with the delete key issued when the link is created (remembered in "My shared links" in the browser). If the delete key is lost, the End-User cannot delete the share earlier on their own and may ask the Licensor to delete it (Section 16.8). After deletion, file and link are no longer available; cached copies become invalid after a short time (usually seconds).',
    },
    {
      id: '16.6',
      heading: 'Public links',
      body: 'Anyone who knows the link can view the model without signing in. The link is unlisted but not secret or protected. The End-User is responsible for passing the link only to people who should see the model. realvirtual Share offers recipients no download of the GLB file; because the model is transferred to the recipient\'s browser for display, the End-User must assume that a recipient can technically obtain a copy. For recipients the model opens in viewer mode only; scripts and live connections to controllers are not executed.',
    },
    {
      id: '16.7',
      heading: 'End-User warranties; prohibited content',
      body: 'The End-User warrants that (a) they hold all rights necessary to the uploaded model and its parts (geometry, textures, metadata) or are entitled to share it, including third-party rights (e.g. vendor CAD data, customer data) and the license terms of any library parts; (b) the model contains no confidential or secrecy-bound information (e.g. customer machines under NDA) and no personal data; (c) the model contains no unlawful, rights-infringing or harmful content, in particular no malware, no files disguised as models and no content violating criminal law or youth protection law. The End-User indemnifies the Licensor against third-party claims arising from a breach of these warranties, to the extent the End-User is responsible for the breach. The End-User grants the Licensor a simple, non-exclusive right to store, copy, display and make the model available via the link for the duration of the share (including technically necessary caching). The Licensor acquires no further rights.',
    },
    {
      id: '16.8',
      heading: 'Reports and removal',
      body: 'Anyone can report a share via "Report this model" in the info box of an opened link or by e-mail to the contact named in the imprint. The Licensor reviews reports and may block or delete shares at any time and without prior notice, in particular on suspicion of a breach of Section 16.7, for abuse (e.g. automated bulk uploads) or for technical reasons. There is no entitlement to restoration. Statutory reporting and disclosure obligations remain unaffected.',
    },
    {
      id: '16.9',
      heading: 'Storage location and data protection',
      body: 'Files are stored with Bunny.net (Bunny CDN / Bunny Storage) in a storage region in Germany without replication outside the EU; metadata (share ID, size, checksum, model name, the End-User\'s e-mail address, timestamps, version and time of acceptance of these terms, hash of the delete key, salted IP hash for abuse prevention) is held in a database in the EU. The e-mail address is not published and is used only to contact the End-User about the share and to handle reports; it is deleted together with the share record, at the latest 90 days after the link expires. IP addresses are not stored in clear text. Delivery and script execution are configured for EU data centres. Details on the processing of personal data are in the privacy policy (https://realvirtual.io/en/privacy/).',
    },
    {
      id: '16.10',
      heading: 'Commercial use',
      body: 'realvirtual Share is intended for demonstration purposes. For commercial use, in particular sharing customer or machine data, the Commercial package with its own hosting is available.',
    },
  ],
};
