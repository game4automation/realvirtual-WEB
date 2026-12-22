# NOTICE

realvirtual WEB — Copyright (C) 2025–2026 realvirtual GmbH <https://realvirtual.io>

This program is free software: you can redistribute it and/or modify it under the terms of the
GNU Affero General Public License version 3 only (AGPL-3.0-only), see [LICENSE](LICENSE), together
with the additional term below.

## Additional term under section 7(b) AGPL-3.0 — attribution notice

The attribution notice contained in this program — the text "Powered by realvirtual WEB ·
AGPL-3.0" with a link to the source code, shown in the user interface (element `#rv-watermark` in
`index.html`) — is a reasonable legal notice and author attribution within the meaning of section
7(b) AGPL-3.0.

It must remain reasonably visible and legible in the user interface of every version of this
program, and of every work based on it, that is used, modified, conveyed or made available to
users over a network under the AGPL-3.0. Its position, size and design may be adapted to the user
interface. It may not be removed, covered by other user interface elements or made illegible,
including through styling, plugins or configuration. Displaying the realvirtual logo is not
required.

Anyone who removes or suppresses the notice violates this license; the rights under the AGPL-3.0
then terminate in accordance with section 8 AGPL-3.0. Removing or replacing the notice is permitted
only under a commercial license from realvirtual GmbH (realvirtual terms, Part B, section 13.6:
<https://realvirtual.io/en/terms/#part-b>).

## Additional terms under sections 7(c) and 7(e) AGPL-3.0 — origin and marks

(c) Modified versions must be marked in a reasonable way as changed from the original. Their
presentation may not suggest that they are an unmodified original, or that they are published or
endorsed by realvirtual GmbH. The attribution notice required under section 7(b) remains in
place: it names the origin of the software, not the provider of the modified version. Next to it
or in the version information, a modified version may state for example: "Based on realvirtual
WEB; modified by <name>, <date>; not an official release of realvirtual GmbH."

(e) This license grants no rights under trademark law to trade names, trademarks or service
marks of realvirtual GmbH. Descriptive and referential uses permitted by law remain unaffected.

No further additional terms within the meaning of section 7 AGPL-3.0 apply.

## Models and library content

For the content listed in the content manifest, CONTENT-LICENSE.md and the exceptions stated
there apply. Versions already published under AGPL-3.0-only remain available under that license.
Program code and parts licensed by third parties keep their respective licenses.

## Native components

`native/rv-mesh-weld/` (closed-mesh weld for CAD imports) is part of this program under AGPL-3.0-only;
it has no third-party dependencies. Its compiled form `src/core/import/rv_mesh_weld.wasm` is built from
that source with `native/rv-mesh-weld/build.ps1` (corresponding source, pinned in `WASM_PIN.json`).

## Commercial modules

The commercial modules of realvirtual (for example the Asset & Kinematics Editor and CAD import)
are not part of this repository and are not licensed under the AGPL-3.0. Their source code is
provided to commercial customers only and may not be passed on, published or combined into a
version distributed under the AGPL-3.0 (realvirtual terms, Part B, section 13.8). The DES experiment
manager is still part of this repository; it becomes a commercial module (ADR-054).
