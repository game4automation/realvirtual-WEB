# Share backend - HTTP contract v2 (plan-2250)

Version: **2.5**, 2026-12-17 (link keys and plaintext share containers). The client and executable contract stub change
with this document. Production server, format validation, CDN and admin tooling
follow in Phase 4, in the private repository.

- Base: **https://share-api.realvirtual.io/v2**, defined once as SHARE_API_BASE.
  Override with VITE_RV_SHARE_API or configureShareApi({ baseUrl, fetchImpl }).
  All routes below are relative to this base. The static viewer has no script.
- Anonymous: no login, session or Authorization header. The per-share deletion
  capability goes only to the API, never to the signed storage URL.
- JSON errors: { "error": { "code": "...", "message": "..." } }.
  Gone responses also carry reason: expired | deleted | blocked.
- API CORS: configured viewer origins only. Preflight permits Content-Type,
  Idempotency-Key and X-Rv-Delete-Key. No storage/HMAC/admin secrets in clients.
- Own-URL links remain independent of this API. Anonymous uploads also accept encrypted RVE1 files.
  Encryption adds no headers and does not change API or storage CORS.

## Removed v1 routes and behaviour

**Removed (404):** POST /auth/request, POST /auth/exchange, GET /auth/session,
POST /auth/logout, GET /shares, GET /shares/:id/download-url,
DELETE /uploads/:id. Bearer sessions, account quotas, selectable expiry and mode
in generated viewer links are removed. Inventory is local.
The v1 promise of a single-use signed URL is removed: a PUT can be replayed
until expiry, but only to incoming/ with identical bound bytes.

## Challenge

GET /challenge -> 200 ALTCHA challenge:

```json
{ "algorithm": "SHA-256", "challenge": "<hex SHA-256(salt + number)>",
  "salt": "<random salt with signed expiry>", "signature": "<HMAC>", "maxnumber": 100000 }
```

Proof is base64 JSON { algorithm, challenge, salt, signature, number }.
Server verifies signature, expiry (five minutes), proof and single consumption.
The stub uses an issuance registry instead of a production HMAC secret;
altchaTestMode lowers work only, never bypasses verification. Missing, forged,
expired and reused proofs fail. Client solveChallenge() loads dynamically and
uses Web Crypto SHA-256; no npm dependency is needed.

## Upload and publication

State: created -> uploaded -> confirmed. Only confirmed bytes resolve.
Deleted/blocked/expired records are tombstones. Unconfirmed uploads and incoming
replay leftovers are swept after one hour.

### POST /uploads

```json
{ "filename": "cell.glb", "email": "jane@example.org", "size": 2048, "sha256": "<lowercase hex>",
  "contentType": "model/gltf-binary", "allowDownload": false,
  "meta": { "name": "Cell", "allowDownload": false },
  "altcha": "<base64 payload>",
  "terms": { "demoNoWarranty": true, "publicLink": true,
    "rightsAndTerms": true, "version": "2026-11-09", "acceptedAt": "2026-11-09T08:00:00.000Z" } }
```

201 response:

```json
{ "id": "<opaque id>", "deleteKey": "<random secret, returned only here>",
  "uploadUrl": "https://storage.example/incoming/<id>/<sha256>?<signature>",
  "uploadMethod": "PUT", "uploadExpiresAt": "<ISO>",
  "uploadHeaders": { "Content-Type": "model/gltf-binary", "Content-Length": "2048",
    "x-amz-checksum-sha256": "<base64 SHA-256>" } }
```

The required email is trimmed and must be 3..254 characters, contain no whitespace
or control characters, exactly one @ with a non-empty local part, and a domain
with a dot and no empty labels. Invalid or missing email returns 400 email-required
before reserving quota or consuming the challenge. Store the address only for
contact/abuse handling, never in public responses, viewer links, GLB metadata or
local share inventory. Delete it with the record (including expiry/takedown).

Only SHA-256 of deleteKey is stored. All three terms fields must be literal
true and version must equal the current /limits termsVersion, otherwise
400 terms-required. terms.acceptedAt is the browser's original acceptance time in
ISO-8601 format. Missing, invalid, future or older-than-400-days acceptance times
also return 400 terms-required. Store terms_version (accepted version),
terms_accepted_at (client acceptance time) and terms_at (server time) on the record.
The client allows five minutes of clock skew when checking consent locally.
Expiry is fixed at **30 days from record creation**; legacy expiry is ignored.
Tier is demo; allowDownload is always false. Client values are ignored.
Errors: 400 email-required / terms-required / invalid-altcha / bad-request, 413 too-large, 429 rate-limited,
503 uploads-disabled. Default per-file limit: 700 MiB (734003200 bytes). Reserve global daily
bytes AND count atomically BEFORE returning the upload target.

### PUT <uploadUrl>

Send bytes directly to S3-compatible storage with the returned signed headers.
The browser supplies actual Content-Length. Signature binds length, SHA-256
checksum and model/gltf-binary. Invalid signature, changed headers or oversized
body fail 403; corrupt bytes fail checksum validation (S3: 400 BadDigest;
stub: 422 hash-mismatch). URL expires within 15 minutes. No deletion key or
API credentials on the PUT. Incoming objects are never publicly downloadable.

### POST /uploads/:id/confirm

Idempotency-Key header required; body { sha256, size }.
200 { id, url: 'https://web.realvirtual.io/?glb=s:<id>', expiresAt: '<ISO>' }.

No authentication. Verify actual stored bytes against the reservation.
CopyObject incoming/<id>/<sha256> -> pub/<id>/<sha256>.glb conditioned on ETag; compare
copy SHA-256 before publishing. Branch on the stored magic: `glTF` keeps GLB v2, parseable
JSON, asset.generator starts with realvirtual WEB, rv_extras present, bounded
PNG/JPEG/KTX2 images only.

An Open link can publish a plaintext package as one GLB. The package manifest
carries the share metadata. The contained GLBs retain their original bytes.
A single uploaded GLB with generator `realvirtual-share-bundle` and
`asset.extras.realvirtual.shareBundle` uses the scene-free V1 container path.
The server checks the BIN layout, file table and inner GLB headers. The root document
keeps the WEB generator and rv_extras rule; other unmodified
documents may have other
generators. They share the 16 MiB JSON budget with
the manifest and a 256-image budget. The ordinary URI, MIME and 64 MiB image
limits apply. Additional bounded storage reads come from the remaining confirm
budget. Incomplete validation refuses publication. Every receiver independently
validates the manifest, hashes and references before loading the root.
`RVE1` uses `validateEnvelope` as specified below.
Unknown magic and invalid files return 422 invalid-content and never
publish. Other errors: 409 not-uploaded before PUT, 422 hash-mismatch,
409 conflict for retired records or different confirm key, 503 uploads-disabled.
Same key AND same body after success return the same result with no republish.
Replay PUT after confirm only recreates incoming/, never changes pub/.

### Encrypted envelope delta (v2.4, plan-2327)

RVE1 is accepted anonymously in a package containing exactly one file. RVE1 in a
package with more than one file returns 422 invalid-content, including mixed
formats across confirm batches, either ordering and retries. No such package
becomes live; accepted GLB-only packages retain their existing behavior.

`validateEnvelope` mirrors `src/core/persistence/rv-crypto-utils.ts` without a
worker import of the viewer: magic RVE1, uint8 flags and KDF (0 = PBKDF2-SHA256, 1 = link key),
little-endian uint32 iterations, uint8 salt length and salt, uint8 info length and
info, then little-endian uint32 chunkSize and chunkCount. Iterations must be
1..1,000,000 for KDF 0 and exactly zero for KDF 1. Reject other KDFs.
Require chunkCount positive and total size at most maxFileBytes. Flags are
0 (one chunk, chunkSize 0) or 1 (positive chunkSize). Each frame contributes 33
bytes of overhead (IV length byte, 12-byte IV, uint32 ciphertext length, 16-byte
GCM tag). Subtract the header and frame overhead from actual object size; the
inferred plaintext must be nonnegative and its chunk count must agree with the
header. Empty plaintext still has one chunk. Full chunks plus tag must fit uint32.

For large downloads serve identity encoding and the exact Content-Length of
the published object. The receiver checks the header, frame sizes, GCM tags
and EOF against that length. Browser frames use 4 MiB and CLI frames 16 MiB.
All our RVE1 writers meet the streaming reader's requirement for uniform
frame sizes, with only the final frame allowed to be shorter.
The original unchunked format is still supported. With `share.largeEnvelope`
disabled, clients continue to enforce 250 MiB even if the API advertises more.
Without a usable Content-Length, desktop and mobile clients buffer the file
up to the smaller of the download budget and 250 MiB.

Validation uses at most two Range reads total, including magic detection: a
28-byte fixed prefix and the rest of the header. This reads exactly the header
for the writer's 16-byte salt. Longer salts may require a window bounded by the
two uint8 lengths (530 bytes maximum); very short headers may end within the
prefix. Such lookahead can include the start of the first frame; ciphertext is
never interpreted or decrypted.
This checks structural size consistency, not GCM integrity or inner GLB content.
Without a plaintext-length field, some shortened ciphertext still has a plausible
size; the receiver must authenticate all frames before loading.

## Package delta (v2.1, plan-2256 section 2.3)

A share is a package of 1..maxFiles GLB files; a document without references is a package of one file,
so there is one upload path. The single-file request above stays valid and is normalised server-side.

POST /uploads additionally accepts, instead of filename/size/sha256:

```json
{ "files": [{ "sha256": "<hex>", "size": 2048, "role": "main" },
            { "sha256": "<hex>", "size": 4096, "role": "asset" }],
  "manifest": { "version": 1, "refs": [{ "container": "<sha256>", "key": "<ref key>", "target": "<sha256>" }] },
  "email": "jane@example.org", "allowDownload": false, "meta": {}, "altcha": "...", "terms": {} }
```

Exactly one main, unique sha256, sizes summed against maxFileBytes (the limit is for the package), at most
maxFiles (64) files, manifest container/target must name files of the package.
The 201 response carries uploads: [{ sha256, uploadUrl, uploadMethod, uploadHeaders }] (one signed PUT per file,
incoming/<id>/<sha256>); for the single-file request shape the top-level uploadUrl/uploadMethod/uploadHeaders are
returned as well. Storage layout: pub/<id>/<sha256>.glb; the download token path pub/<id>/ covers all files.

POST /uploads/:id/confirm validates EVERY file (hash, size, GLB format, WEB generator marker) and the manifest.
Because an edge invocation has a hard subrequest budget, confirm works in batches: while files remain it answers
202 { state: 'processing', remaining: <n> } and the client repeats the identical call (same Idempotency-Key)
until 200. A one-file package completes in the first call. (The stub and the client loop for 202 follow with
plan-2256 Phase 1; the server implements it now.)

GET /shares/:id/resolve additionally returns bundle: { manifest, files: { <sha256>: <token url> } } when the
package has more than one file; url remains the token URL of the main file.

## Mail delta (v2.3, plan-2315)

`GET /limits` additionally returns `mailEnabled: boolean` (default false). The client retains only boolean
values and treats missing or malformed values as false. Only true enables the dialog hint:
"We'll email you the link and a button to delete this share. Never shown in the link."

When mail is enabled and the share has an email, successful confirm atomically inserts one unique
`share-created` outbox entry with the live transition and recipient quota (default three mails per UTC day,
keyed by the salted HMAC of the lowercase address). Replay and concurrent confirm never enqueue twice.
Reaching the mail quota still publishes the share. Legacy NULL-email rows enqueue nothing. The address
is not verified. A private relay polls the outbox; no viewer command or MCP tool can send mail.

Admin-Bearer-only `POST /admin/mail/claim` with `{ worker }` leases one due mail for ten minutes or returns 204.
The reply contains `{ id, leaseId, leaseUntil, attempt, template, lang: 'en', to, params }`;
`params` includes `modelName`, `shareUrl`, `expiresAt` and `deleteUrl`, read from the share at claim time.
There is no sender field. The outbox stores no recipient or delete token. Cancel retired/expired shares before claim.
For GLB, `template` remains `share-created` and all four params remain unchanged.
For server-validated RVE1, `template` is `share-created-encrypted`; params contain
only `modelName`, `expiresAt` and `deleteUrl`. Its text and HTML contain management/
deletion information and "The opening link was shown only in your browser — keep
it safe." They contain no opening URL (`?glb=`), fragment key (`#k=`), or password
parameter. The verified format is persisted atomically with publication progress,
so retries and later mail claims cannot fall back to the GLB opening-link mail.
The server never receives the opening key or password.
`POST /admin/mail/:id/result` accepts `{ leaseId, outcome, retryClass?, code }` with outcomes
accepted/retry/failed/unknown. Retries use source-owned persisted backoff/attempts; auth retries wait 15 minutes
without consuming attempts. A booked result answers 200 `{ ok: true, state }` with the stored state (a retry that
exhausted the attempts reads `failed`). Only `queued` rows are cancelled; a leased row ends through its result or
lease expiry. Repeated identical outcomes are 200 without mutation, conflicting outcomes are
409 result-conflict, and foreign leases are 409 stale-lease. Expired leases become unknown; late results may
reconcile using the stored lease id. Sweep clears due payloads and deletes final rows after 30 days.

`GET|HEAD /shares/:id/delete?t=<token>` serves a static English confirmation page; neither method deletes.
`POST /shares/:id/delete` accepts an `application/x-www-form-urlencoded` body `t=<token>` and invokes
normal share retirement. Valid live shares return 200 with a POST form or "The share was deleted.";
retired shares return 200 "This share no longer exists.". Wrong tokens and unknown ids return the same
404 "This link is not valid."; valid expired tokens return 410. All methods consume the existing delete IP
quota first (429 when exhausted). Mail disabled returns JSON 404. HEAD has no page body.

The token is base64url HMAC-SHA256 over `share-delete|v1|<id>|<expires_at_ms>`, fixed at 43 characters,
verified in constant time and invalid after key rotation. Links contain neither email nor recipient hash.
Pages have no JavaScript, escape the model name (80 characters max), and send `Content-Type: text/html; charset=utf-8`,
`Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow`,
`X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`.

## Resolve, deletion and reporting

GET /shares/:id/resolve -> 200:

```json
{ "id": "<id>", "url": "https://download.example/pub/<id>/<sha256>.glb?<token>",
  "tokenExpiresAt": "<ISO, 10 min>", "shareExpiresAt": "<ISO, 30 days>",
  "allowDownload": false, "tier": "demo", "meta": { "name": "Cell" } }
```

404 `{ "error": { "code": "not-found", "message": "not-found" } }` for unknown/unpublished IDs;
410 with `error.code: "gone"` and top-level expired/deleted/blocked `reason` for tombstones;
503 downloads-disabled; 429 rate-limited. Lazy expiry removes bytes and keeps an
expired tombstone. Structured results carry tier and policy data for Phase 2.

DELETE /shares/:id with X-Rv-Delete-Key: <secret> -> 204.
Missing/wrong key (also unknown id) -> 403 forbidden. Works for reservations too,
so failed uploads can be abandoned. Keep tombstone; later resolve is 410 deleted.

POST /shares/:id/report { reason, message? } -> 202.
Malformed body -> 400, unknown id -> 404, rate limit -> 429 rate-limited.
No login or deletion key required.

GET /limits -> 200 { maxFileBytes: 524288000, expiryDays: 30, uploadsEnabled,
downloadsEnabled, tier: 'demo', termsVersion: '2026-11-09b' }.
Refresh on dialog open and after upload/deletion. Failed/missing limits disable
uploads and offer retry. Existing own-URL receiver links remain supported.

## Local inventory

localStorage['rv-share/mine'] = [{ id, url, deleteKey, name, expiresAt }].
Reads/parsing/writes are guarded. Add only confirmed shares, remove on successful
deletion. MySharesPanel reads locally without GET /shares. Disabled/full/corrupt
storage must not break rendering or successful upload. Lost browser storage
loses deletion capabilities; reports and admin takedown remain available.

## Production obligations (Phase 4)

Private standalone server and Bunny Database in EU; storage DE, no replication.
Rate limits per salted IP hash, global atomic upload reservations, resolve daily
counts (default 200/share/day), bounded reports. RV_SHARE_UPLOADS_ENABLED and
RV_SHARE_DOWNLOADS_ENABLED shut down issuance; CDN Edge Rule blocks already
issued tokens too. DB failure fails closed 503; S3 failure closes uploads 503,
with no streaming fallback.

Download zone exposes only /pub/. HS256 tokens last ten minutes; token_path MUST
end with / to prevent adjacent-id leakage. Serve model/gltf-binary, nosniff,
Content-Disposition: attachment, X-Robots-Tag: noindex. Delete/block/expiry delete
storage AND purge CDN; revocation at most token TTL, normally seconds. Zone
bandwidth and per-IP limits bound replay within the residual ten-minute window.

Admin-secret-only routes: POST /admin/sweep, POST /admin/block/:id,
GET /admin/reports. An external daily scheduler invokes a bounded, repeatable
sweep for expiry, orphans and replay leftovers. Staging expiry tests use
pre-expired fixtures; no public test-time bypass.
