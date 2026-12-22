# realvirtual WEB Multiuser System

> **Applies to:** Community runtime and public extension APIs. Examples of commercial or optional integrations require the corresponding feature or separate product.
> **Reference baseline:** multiuser v2 (plan-789, 2026-12-03); the Unity-hosted sections describe protocol v1.
> See the [edition comparison](README.md#community-edition-vs-commercial) and [getting started](doc-getting-started.md).

Technical documentation for the real-time multiuser collaboration system in realvirtual WEB.

## Multiuser v2 (current, plan-789)

The browser speaks **protocol v2 only**. A browser tab is the **leader** (it runs the simulation); every other
participant is a **follower** that reloads the same document read-only and applies the leader's encrypted
snapshot and deltas. The sections further below that describe Unity as the host (`MultiplayerWEB.cs`, port
7000) document **protocol v1**, which the browser no longer speaks: Unity-hosted sessions do not work until
Unity speaks v2.

| Piece | Where |
|-------|-------|
| Protocol, codec, acceptance rules | `src/core/multiuser/rv-mu-protocol.ts`, `rv-mu-codec.ts`, `rv-mu-accept.ts` |
| End-to-end encryption (AES-256-GCM, HKDF-SHA256): WebCrypto where the page is a secure context, else the lazily loaded `@noble/hashes` + `@noble/ciphers` (plan-2620) | `src/core/multiuser/rv-mu-crypto.ts` |
| Model streaming (plan-2620 P4), provision, invitations | `rv-mu-model-stream-leader.ts`, `rv-mu-model-stream-receiver.ts`, `rv-mu-model-data.ts`, `rv-mu-model-share.ts` |
| Transports | same machine: `rv-mu-broadcast-transport.ts` (BroadcastChannel); network: `rv-mu-ws-transport.ts` (CONNECT relay `/multiuser`) |
| Leader publisher / follower applier | `rv-mu-leader-publisher.ts`, `rv-mu-follower-applier.ts` |
| Session owner (lazy feature `multiuser`) | `src/plugins/multiuser-plugin.ts`, `src/features/multiuser.register.ts` |
| UI | activity-bar *Multiuser* panel (`MultiuserPanel.tsx`), *Settings ▸ Multiuser*, join consent dialog |

**Start a session.** Open a saved document, open the *Multiuser* panel, enter a name, pick the transport and
press **Start session**. The tab becomes leader and shows the session code and **Copy invite link**.

- *Same machine (browser tabs)*: no server; the link carries `muTransport=same-machine`. Open it in another tab.
- *In network (CONNECT)*: no address to type. Without the LAN share (below) the relay is the CONNECT that serves
  the page (`ws(s)://<host>/multiuser`); a manual relay address exists only as an override under **Advanced**. The
  leader sends `room_join{role:"host"}` and receives `room_created{joinCode, roomKey}`; the tab draws a fresh
  32-byte session secret. The invite link carries `server` and `joinCode` in the query and `rk` (room key) and
  `k` (session secret) in the **fragment**, which never reaches a server. The relay only forwards ciphertext.

**In the local network without a project (plan-2620, stage development, gate `multiuser.lan`).** With CONNECT's
tray entry *Allow multiuser in network* on, CONNECT runs a separate keyless LAN host (`http://<lan-ip>:5101`, see
`doc-connect.md` § *Multiuser in the local network*). The panel reads `GET /health/detail → multiuserLan` from its own
CONNECT (`enabled`, `wsUrl`, `viewerUrl`, `shellAvailable`); `enabled=false` shows "In CONNECT, switch on 'Allow
multiuser in network'" instead of an address field. On **Start session**:

1. The leader joins its relay and receives `room_created{joinCode, roomKey, features}`. Model provision
   also works with a relay override (including brain/wss), without CONNECT or a host secret.
2. The **saved** GLB (`prepareShareBytes`: save first, refuse external placements, at most 255 MiB) is
   copied and hashed locally. Its sha256 is the model revision. Bytes remain in leader memory until
   replacement or leave; no WEB path calls `/multiuser/blob`. CONNECT's old endpoints remain installed.
3. For document-check compatibility, snapshots retain `DocRef { kind: 'connect-blob', revision:
   'sha256:<hex>', shareId: <room>, shareKeyId: <hex> }`. `shareKeyId` now identifies the revision;
   transport and key selection come from the stream marker and revision. **Provide saved model again**
   replaces the bytes/key and immediately broadcasts a snapshot naming the new revision.
4. Invitations carry `glb=rvmu-stream:<hex>&glbKind=rvmu-stream&rev=<hex>`, relay, join code and name;
   `rk` and `k` remain fragment-only. A `wss:` guest relay selects `SHARE_PUBLIC_VIEWER_BASE`; `ws:`
   selects `multiuserLan.viewerUrl`, avoiding https-to-ws mixed content. The LAN address selector and
   `shellAvailable` behaviour remain. A stream invite carries no blob URL or upload key.

**P4 transfer protocol.** A transfer observer is a relay member but has no roster entry, colour,
ghost or selection. The leader checks the relay role before accepting peer state. Observers send
only `{selfId, model: {rev, have}}` inside the versioned `peer_state` inner content (`have=-1` requests;
otherwise the highest contiguous chunk index). They use `HKDF-SHA256(k, salt="rv-mu-v2",
info="rv-mu-v2/model/<rev>")`, independent of the host epoch, for requests and acknowledgements.
Followers retain their existing epoch/session key for full presence and may include `model`.
Sender sequence grows strictly per observer id and revision and advances only after authentication
and role validation; host epoch changes do not reset it.

The host sends `model_chunk` (reliable, no stream, required `target`) through the publisher's one
host sequence/send chain, sealed with the model key. Standard envelope AAD is unchanged. Only the
authenticated inner content supplies `{rev,index,total,byteLength,bytes}`; bytes use canonical padded
base64. Chunks contain at most 128 KiB raw GLB bytes (outer JSON below 240 KiB), with a four-chunk
window. Acks must advance and cannot exceed the last actually sent index. Repeated `have=-1` is
idempotent; one retry chunk after five seconds elicits a fresh cumulative ack if an ack was lost.
Thirty seconds without ack progress aborts and releases the slot. There are two active transfers
at most, others wait, and at most two restarts per member/revision after an abort. A new connection
id starts from zero. Leave, close and replacement invalidate queued sends and release timers/keys.
The leader panel shows a guest counter and per-transfer percentage/status.

**W2 guest boot (variant b).** The early share resolver accepts the inert `rvmu-stream:<rev>`
source identity. With `glbKind=rvmu-stream` and `muRole=follower`, the existing share-boot source
fetch joins temporarily as `observer`, waits for the relay's `selfId`, and requests `{rev,have:-1}`.
The receiver authenticates with the model key independently of snapshots and host epochs. It
accepts only contiguous indices, ignores duplicates and gaps, and requests recovery with the
current cumulative ack. Authenticated size/total/chunk constraints precede its single allocation.
Each change in `have` schedules the full model-only state, with a minimum 67 ms send interval;
the last change flushes within that interval without mouse movement. Duplicates also elicit the
current cumulative ack so displaced acknowledgements recover.

After sha256 verification the receiver closes its WebSocket and waits for the **actual browser
close event**, bounded at three seconds. Only then do bytes reach the existing share audit and
untrusted `loadModel(data)` path. The initial model clear therefore has no running follower
session to reset. The normal URL entry joins after `whenSceneReady()` and requests a fresh snapshot.
`rv-mu-follower-join-retry.ts` retries a full-room response exactly once after one second on a
fresh socket, then reports **Session is full**. Regular followers discard `model_chunk` before
their decode/model queue; only the observer processes it.

Thirty seconds without contiguous byte progress reports **Connection too slow**. Authentication,
schema or hash failure reports **Model check failed** and loads nothing. Success, timeout, relay
or leader failure, full room, page navigation and a superseding boot release timers, socket
handlers, the derived key and owned byte buffers. Failed buffers are zeroed; verified bytes pass
to the loader, and the share card keeps no second copy. Only the in-memory credentials needed
for follower join and **Reload** are retained. External references still fail the P2 audit before
loading. The guest creates no signal writer, project, draft or storage entry. No HTTP model request
is made; old `glbKind=rvmu` invitations also fail without HTTP. The `multiuser.lan` gate and release
stages remain unchanged.

**P4 remote validation.** The focused Node suites are `tests/mu-model-stream-codec.node.test.ts`,
`tests/mu-model-stream-leader.node.test.ts`, `tests/mu-model-stream-presence.node.test.ts`,
`tests/mu-model-share.node.test.ts`, `tests/multiuser-panel-lan.node.test.ts`,
`tests/follower-boot-from-blob.node.test.ts`, `tests/mu-follower-doc-check.node.test.ts` and
`tests/mu-presence.node.test.ts`. W2 adds `tests/mu-model-stream-receiver.node.test.ts`,
`tests/follower-boot-from-stream.node.test.ts`, `tests/mu-follower-stream-routing.node.test.ts`
and the shared fake relay `tests/helpers/mu-model-stream-relay.ts`. The browser routing regression
is `tests/boot-start-model-decide.test.ts` (stream `glb` reaches the share entry). Retain the existing
crypto/protocol/publisher, follower write/boot, share audit and browser UI regression suites.
Contract guards for this change: `tests/core-plugin-boundary.node.test.ts`,
`tests/file-size-ratchet.node.test.ts`, `tests/multiuser-lazy-activation.node.test.ts`,
`tests/feature-manifest-consistency.node.test.ts`, `tests/private-internal-gate.node.test.ts`,
`tests/plugin-teardown-drift.node.test.ts`, `tests/clear-model-plugin-order.test.ts`,
`tests/ui-language.node.test.ts`, `tests/label-sprite-contract.test.ts`,
`tests/bind-direction-validation.test.ts`, `tests/mapping-direction-compat.test.ts`,
`tests/connect-signal-direction-edit.test.ts` and `tests/signal-writer-inventory.test.ts`.
The shared fixture adds `modelStreaming` without changing the existing vector sections. CONNECT
and mu-relay currently keep their relay conformance cases inline rather than reading that file.
W2's tests are written for remote execution: no local Vitest or typecheck was run. Actual CONNECT
blocked-send (>5 s), mu-relay socket-buffer/queue measurements with active simulation, transfer
rate measurements and the two-machine guest acceptance remain required before P4 release.
The public demo still requires an authorized `multiuser.lan` stage change and deployment.

**Follower frames (plan-2620 A).** The viewer renders on demand and a follower runs no simulation: every accepted
packet calls `markRenderDirty()` on the host, and the drive/MU interpolation keeps requesting frames until it has
reached its target, so a guest updates without any input.

**Crypto without a secure context.** `http://<lan-ip>` has no `crypto.subtle`. `rv-mu-crypto.ts` then uses the
audited `@noble/hashes` (HKDF, SHA-256) and `@noble/ciphers` (AES-256-GCM), loaded only by dynamic import, so a
secure-context page never downloads them. Both backends produce the same frozen vectors
(`tests/fixtures/mu-protocol-vectors.json`, shared with the public relay of plan-2619).

**Legacy RVMU blob v1 format** (the WEB HTTP route is retired; little-endian; `rv-mu-blob.ts`). 64-byte header: `"RVMU"`, version 1, 3 reserved, `chunkSize`
u32 (65 536 … 16 777 216, default 4 MiB), `count` u32 = ceil(plainSize / chunkSize), `plainSize` u64 (1 … 255 MiB),
32-byte sha256 revision, 8 reserved. Then per chunk `AES-256-GCM(plain_i) ‖ tag(16)` with key
`deriveShareKey(k, shareKeyId)`, IV `0x00000000 ‖ u64 BE(i)` and AAD `header ‖ "rvmu1|" ‖ shareId ‖ "|" ‖ i`.
The total length must be `64 + plainSize + 16·count`; header and length are checked before any buffer is allocated.

**Document check.** The follower compares each snapshot's `DocRef` with what it loaded and applies **nothing**
while they differ: a blob guest whose `rev` differs sees *Leader model changed* with a **Reload** button (a
navigation to a guest link of the new version with the kept fragment, not a browser reload); a guest whose own
document differs from the leader's `url` DocRef sees *Different document than the leader*. A guest with its own
project facing a blob share cannot hash its own document and is accepted as before.

**Heartbeat.** When `room_created`/`room_state` carry `features: ["heartbeat"]`, the WebSocket transport sends
`{"type":"heartbeat"}` every 30 s (CONNECT drops a heartbeating connection after 120 s of silence; older relays
never announce it and never get one). The timer stops with the socket.

**Two machines over Tailscale.** On the leader's machine publish CONNECT once:
`tailscale serve --bg --https=5100 http://127.0.0.1:5100`. As relay URL enter
`wss://<leader-magicdns>:5100/multiuser?apikey=<CONNECT key>` (a remote peer needs the key; loopback does not),
start the session and send the invite link. The follower opens the link with the host part replaced by **their
own** `http://localhost:5100` (same document in the same project on both machines), so only the relay crosses
the network.

**Follower.** Reads only: the follower boot (below) starts no logic, no interfaces and no spawning, the signal
store accepts only the `replication:multiuser` writer, simulation commands answer `FOLLOWER_MODE` and the AI
bridge refuses viewer tools. **Leave session** reloads the document normally.

**Presence: see each other (plan-2620 P3, gate `multiuser.lan`, encrypted relay sessions only).** Every other
participant appears as a **ghost** - a cone in their view direction with a name tag - and their **selection** as
emphasis in their colour with a name label beside the part (several people on one part: the colour of whoever marked
it last, the label lists all names). One colour per participant everywhere, also in the panel's participant list:
the host has the standard selection blue (`DEFAULT_SELECTION_STYLE`), guests get distinct palette colours from the
leader, a free `multiuserColor` wish is honoured. Your own selection is never changed. Code:
`rv-mu-presence.ts` (colours, follower store, guest sender), `rv-mu-presence-leader.ts` (trust boundary, fan-out),
`rv-mu-presence-view.ts` (ghosts, labels, emphasis).

| Envelope | Direction | cls / stream | Content (encrypted) | Rate |
|---|---|---|---|---|
| `peer_state` | guest → host only | latest / `peer` | `{selfId, pose:{pos[3], dir[3]}, selection[≤16 × ≤128]}`, always complete | ≤ 15/s, ≥ 67 ms apart, only on change |
| `presence_pose` | host → guests | latest / `presence` | `{poses:[{id, pos, dir}]}` of all participants | ≤ 15 Hz, only on change |
| `presence_selection` | host → guests | reliable | `{id, rev, selection}`: ONE participant's complete selection | ≤ 5/s per participant, final state ≤ 200 ms after the last change |
| `presence_roster` | host → guests | reliable | `{members:[{id, name ≤ 40, color, role}]}` | on join, leave, colour change |

- **Presence follower.** Sends `peer_state` only once the relay told it its `selfId` (`room_state`) and a host epoch is known;
  its presence sequence restarts with every host epoch. Model-only observers instead use the revision-specific
  model key and sequence described above. No guest sends plaintext `avatar_update`/`cursor_ray`.
- **Leader = trust boundary.** One replaceable pending slot per member (latest wins before decryption), at most two
  decryptions in flight, ciphertext ≤ 3 KiB + tag. Accepted only when it authenticates, the inner `selfId` equals the
  relay's `from`, `seq` grows within (host epoch, from) and the sender is a member; the counter moves only after
  that. Leave, host reset and epoch change discard pending decryptions and counters. Selections keep only
  addresses that resolve exactly (node-identity 4). Names and colours never come from a guest. Drops are counted
  (`MuPresenceLeader.dropped`), never thrown. At most 16 participants (host included) get presence.
- **Fan-out** runs through the publisher's one host sequence (`emitPresence`). Join/resync: right behind the
  targeted snapshot the guest gets roster, every selection and the poses, targeted. A new epoch re-sends all.
- **Follower.** Presence goes to its own store at admission (`onPresence`), outside the snapshot supersession of
  the render frame - a model keyframe never discards it; a selection is taken only with a higher `rev`. Drawing
  happens in the render frame (`onBeforeFrame`, overlay layer, never pickable, emphasis via
  `overlay.emphasize(nodes, channel, { color })`). Presence is no signal and no writer; follower locks are unchanged.
- **Leave/timeout** (relay `room_leave`, liveness timeout, host gone, connection lost, model clear) removes ghosts,
  labels and emphasis; the plugin releases its overlay.
- Relay side (CONNECT `MultiuserRelayBridge`, Brain `mu-relay`): `peer_state` is the only guest envelope and goes to
  the host alone (a `target` is forwarded but never routes), `presence_*` only from the host, ciphertext ≤ 4096
  bytes (`payload_too_large`), > 15 `peer_state`/s silently dropped. Shared cases: `presence` in
  `tests/fixtures/mu-protocol-vectors.json`.

---

## Follower Mode (reload boot)

Joining a session as a follower **reloads the document in follower mode**; leaving reloads it normally. There is no runtime
switch inside a running viewer, so no state has to be suspended, deferred or restored.

| Step | What happens |
|------|--------------|
| Join | The plugin navigates to the same document URL with `muRole=follower` plus the join parameters (`server`, `joinCode`, `name`, `multiuserColor`, `role`) and the key in the fragment `#rk=<roomKey>&k=<secret>`. If the viewer holds unsaved work, the existing Save / Discard / Cancel guard runs first; Cancel aborts the join. Runtime state from before the join is intentionally lost. |
| Follower boot | `muRole=follower` is read once (`isFollowerBoot()` in `rv-follower-flag.ts`) and is immutable for the lifetime of the page. The plugin joins in place and applies the leader's snapshot and deltas. |
| Leave | The plugin navigates to the same URL without the follower and join parameters; the document loads fresh from its saved state. |

In a follower boot these subsystems never start (each start site calls `bootSkips(id)` / `bootSubsystem(id, start)`):
`interfaces`, `connect-stream`, `connect-gateway`, `logic-engine`, `des-runner`, `signal-bindings`, `behavior-scripts`,
`recording-play-on-start` and `source-spawn`. The signal store additionally keeps a write gate: only the
`replication:multiuser` writer may write; every other attempt is dropped and listed in `SignalStore.rejectedWriterIds()`.
Simulation commands (`sim.*`, DES run control, drive commands) answer `FOLLOWER_MODE`.

Guard tests: `tests/follower-boot-nothing-starts.node.test.ts`, `tests/follower-reload-e2e.node.test.ts`,
`tests/mu-v1-removed.node.test.ts`.

---

## Architecture Overview

The multiuser system enables multiple users to collaborate in a shared 3D digital twin session with full state synchronization. It operates on a **server-authority model** where Unity (or a relay server) is the source of truth for simulation state.

```
                    +-----------+
                    |   Unity   |   (MultiplayerWEB.cs)
                    |  Port 7000|   Host / Source of Truth
                    +-----+-----+
                          |
              +-----------+-----------+
              |                       |
        +-----+-----+          +-----+-----+
        | Browser A  |          | Browser B  |
        | (operator) |          | (observer) |
        +------------+          +------------+

        --- OR via Relay Server ---

        +--------+      +-------+      +--------+
        | Unity  +----->| Relay +----->|Browser |
        | (host) |<-----+Server |<-----|  (N)   |
        +--------+      +-------+      +--------+
                       Port 7000
```

### Connection Modes

| Mode | Description | Use Case |
|------|-------------|----------|
| **Local** | Browser connects directly to Unity WebSocket server on LAN | Same network, low latency |
| **Relay** | Unity + browsers connect to a relay server | Remote access, firewalls, Teams integration |

### What Gets Synchronized

| Data | Synced? | Rate | Direction | Stored for Late Join? |
|------|---------|------|-----------|-----------------------|
| Drive positions + speed | Yes | 60 Hz | Server -> Clients | Yes (state_snapshot) |
| MU positions + rotations | Yes | 50 Hz | Server -> Clients | No |
| MU lifecycle (spawn/destroy) | Yes | 50 Hz | Server -> Clients | No |
| MU gripping (parent changes) | Yes | 50 Hz | Server -> Clients | No |
| Signal values | Yes | On write | Bidirectional | Yes (state_snapshot) |
| Avatar camera positions | Yes | 20-30 Hz | Bidirectional | No |
| VR controller positions | Yes | 20-30 Hz | Client -> Others | No |
| Cursor rays | Yes | On send | Client -> Others | No |
| Drive jog/stop commands | Yes | On action | Operator -> Server | No |

---

## Protocol Reference

All messages are JSON over WebSocket on port 7000.

### Client -> Server Messages

#### room_join
Sent immediately after WebSocket opens.

```json
{
  "type": "room_join",
  "name": "Alice",
  "color": "#2196F3",
  "role": "operator",
  "xrMode": "none",
  "joinCode": "ABC123"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| name | string | Yes | Display name |
| color | hex string | Yes | Avatar color |
| role | `"operator"` or `"observer"` | Yes | Permission level |
| xrMode | `"none"`, `"vr"`, or `"ar"` | Yes | XR mode for avatar rendering |
| joinCode | string | No | Room code for relay sessions |

#### avatar_update
Sent at 20-30 Hz with camera/controller state.

```json
{
  "type": "avatar_update",
  "headPos": [1.5, 2.0, 3.5],
  "headRot": [0.0, -0.7, 0.0, 0.7],
  "cameraTarget": [0.0, 1.0, 0.0],
  "leftCtrl": { "pos": [0.5, 1.2, 0.3], "rot": [0,0,0,1], "active": true },
  "rightCtrl": { "pos": [-0.5, 1.2, 0.3], "rot": [0,0,0,1], "active": true }
}
```

- `leftCtrl` / `rightCtrl`: Only sent when `xrMode === "vr"`, null otherwise.

#### signal_write (operator only)
```json
{
  "type": "signal_write",
  "signalPath": "Cell/Signals/Start",
  "value": true
}
```

#### drive_jog (operator only)
```json
{
  "type": "drive_jog",
  "drivePath": "Robot/Axis1",
  "forward": true
}
```

#### drive_stop (operator only)
```json
{
  "type": "drive_stop",
  "drivePath": "Robot/Axis1"
}
```

#### cursor_ray (all roles)
```json
{
  "type": "cursor_ray",
  "origin": [0, 1, 0],
  "direction": [0, 0, 1]
}
```

### Server -> Client Messages

#### room_state
Broadcast to all clients when any player joins or leaves.

```json
{
  "type": "room_state",
  "players": [
    {
      "id": "uuid-1234",
      "name": "Alice",
      "color": "#2196F3",
      "role": "operator",
      "xrMode": "none",
      "headPos": [1.5, 2.0, 3.5],
      "headRot": [0.0, -0.7, 0.0, 0.7]
    }
  ]
}
```

#### state_snapshot
Sent only to the newly joined client for late-join recovery.

```json
{
  "type": "state_snapshot",
  "signals": [
    { "path": "Cell/Signals/Start", "type": "bool", "value": true },
    { "path": "Cell/PressureGauge", "type": "float", "value": 42.5 }
  ],
  "drives": [
    { "path": "Robot/Axis1", "position": 150.0, "speed": 100.0 }
  ],
  "players": [
    { "id": "uuid-1234", "name": "Alice", "color": "#2196F3", "role": "operator", "xrMode": "none" }
  ]
}
```

#### drive_sync
Broadcast at 60 Hz (delta-only: only changed drives included).

```json
{
  "type": "drive_sync",
  "drives": [
    { "path": "Robot/Axis1", "position": 45.5, "speed": 10.0 },
    { "path": "Robot/Axis2", "position": 20.0, "speed": 5.0 }
  ]
}
```

#### drive_sync_idx (Opt 7: Path Table) — not supported by the web client
Indexed variant of `drive_sync` defined on the Unity side. The WebViewer multiuser plugin neither
acknowledges a path table nor handles `drive_sync_idx`, so keep `UseDrivePathTable` off for web clients.

```json
{
  "type": "drive_sync_idx",
  "drives": [
    { "i": 0, "p": 45.5, "s": 10.0 },
    { "i": 2, "p": 20.0, "s": 5.0 }
  ]
}
```

#### mu_sync
Broadcast at ~50 Hz. Each message carries the **complete** MU list (full snapshot, not a delta);
the client adds new paths, removes missing ones and updates the rest (`_applyMUSync`).

```json
{
  "type": "mu_sync",
  "mus": [
    {
      "path": "Created/MU_001",
      "name": "Material_001",
      "source": "Source1",
      "pos": [1.5, 0.8, 3.5],
      "rot": [0, 0, 0, 1]
    },
    {
      "path": "Robot/Gripper/MU_002",
      "name": "Material_002",
      "source": "Source1",
      "pos": [0.1, 0.0, -0.2],
      "rot": [0, 0.5, 0, 0.866],
      "parent": "Robot/Gripper"
    }
  ]
}
```

- Free MUs: `pos`/`rot` in world coordinates, no `parent` field.
- Gripped MUs: `pos`/`rot` in local coordinates relative to `parent`.

#### avatar_broadcast
Relayed avatar updates from other clients.

```json
{
  "type": "avatar_broadcast",
  "id": "uuid-1234",
  "headPos": [1.5, 2.0, 3.5],
  "headRot": [0.0, -0.7, 0.0, 0.7],
  "cameraTarget": [0.0, 1.0, 0.0],
  "leftCtrl": null,
  "rightCtrl": null
}
```

#### error
```json
{
  "type": "error",
  "code": "permission_denied",
  "message": "Only operators can write signals"
}
```

Error codes: `permission_denied`, `invalid_request`, `not_found`, `parse_error`, `not_joined`.

---

## Ownership & Authority Model

When multiuser connects, the server becomes the **sole authority** for simulation state.

### Ownership Transitions

**On first `drive_sync` or `state_snapshot`:** drives become non-owners and local
DrivesPlayback stops. On first `mu_sync`, sources, sinks and zones become non-owners,
stopper pushing is disabled and preplaced-MU activation is blocked.

**On transport close, explicit leave, model clear or plugin deactivation:** remote
ownership is released, drives/sources/sinks/zones regain local ownership, stopper
pushing and preplaced-MU activation are unblocked, and buffered drive/MU packets
are discarded. Playback is not restarted and preplaced MUs are not activated
automatically. Incoming simulation state is ignored while the plugin is deactivated.
The next sync after reconnect or reactivation takes remote ownership again.

For a relay host previously seen with `role: "host"`, its existing `room_leave` or
removal from `room_state` also releases ownership. There is no dedicated host-loss
message in v1; the browser's own socket can remain connected after the host leaves.

### Drive Sync Behavior

| Drive Type | Position Synced? | Speed Synced? | Behavior |
|------------|------------------|---------------|----------|
| Positioning (linear/rotary) | Yes (snap) | Yes | Direct position assignment |
| Transport Surface (conveyor) | No | Yes (speed only) | Speed drives MU transport, mesh stays fixed |

No interpolation or smoothing is applied — at 60 Hz sync rate, direct snapping is imperceptible.

### MU Sync Behavior

The server sends the complete list of all active MUs every frame. The client:
- **Creates** MUs that exist on server but not locally (clones from Source template)
- **Updates** position/rotation of existing MUs
- **Removes** MUs that no longer appear in the server list
- **Reparents** gripped MUs under the grip node (local coordinates)

### Signal Sync

- **State snapshot** on late join: bulk-applies all signal values
- **signal_write** from operators: relayed to all other clients, stored for late joiners;
  the web plugin does not apply incoming `signal_write` messages
- There is no continuous host-to-browser signal stream in v1, only snapshot application
- Sensors, LogicSteps and PLC simulation remain active locally, so locally computed
  signals can diverge from the host; an observer is not a simulation-free follower

---

## Role-Based Permissions

| Action | Observer | Operator |
|--------|:--------:|:--------:|
| View scene & avatars | Yes | Yes |
| Receive drive/MU/signal state | Yes | Yes |
| Send avatar position | Yes | Yes |
| Send cursor ray | Yes | Yes |
| Write signals | No | Yes |
| Jog/stop drives | No | Yes |

These permissions describe the client guard. Roles are **not enforced end to end**
in the current system: the relay forwards control messages regardless of role, and
Unity treats relayed commands as coming from a synthetic operator. The browser now
blocks non-operators from sending `signal_write`, `drive_jog`, `drive_stop`, shared-view
toggles, `look_at` and annotation writes, including the annotation sync callback.
This is client-side protection, not a server-side authorization boundary.

The current relay silently discards shared-view, `look_at` and annotation messages;
the client guard does not add relay support for them.

---

## Relay Server

A relay server is a Node.js WebSocket multiplexer that enables multiuser sessions when clients cannot reach Unity directly (firewalls, NAT, Teams meetings, public web sessions).

> **The relay server source code lives in a separate repository.** It is no longer bundled with realvirtual WEB. The settings store ships with a default hosted relay URL (`wss://download.realvirtual.io/relay`) and the realvirtual WEB plugin handles both `local` and `relay` connection modes (see `connectionMode` in [multiuser-settings-store.ts](src/core/hmi/multiuser-settings-store.ts)).

> **The hosted relay endpoint is `wss://download.realvirtual.io/relay`.** That is the value
> every shipped artefact carries: the browser default (`relayUrl` in
> `src/core/hmi/multiuser-settings-store.ts`), the Multiuser panel fallback, the Teams
> configuration page, and the demo project's `settings.json`. A different URL appears in the
> tooltip of Unity's `RelayServerUrl` field — that is an illustrative example only, not a
> default; the field itself ships empty and you must fill it in.
>
> Whichever endpoint you use, `RelayServerUrl` on the Unity host and `relayUrl` in the browser
> settings must name the *same* endpoint. Unity will not adopt the browser default for you.

> **Everything in this section describes code that is not in this repository.**
> The **relay repo's own README is the authoritative source** for the relay's
> endpoints, rate limits, CLI flags and deployment. The tables below are a
> convenience summary that cannot be verified from here and may drift — check
> the relay README before relying on any specific number.

### Architecture
- Express.js HTTP + `ws` WebSocket on a single port (default 7000)
- Room-based session management with alphanumeric join codes
- Heartbeat pings to detect stale connections
- Automatic room cleanup after the last client leaves

### Endpoints

*(Summary — authoritative source: relay repo README.)*

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/health` | GET | `{ status: "ok", rooms: N, clients: N }` |
| `/model.glb` | GET | Serves GLB file if `--model` CLI arg provided |

### Rate Limiting

*(Summary — authoritative source: relay repo README.)*

| Role | Limit |
|------|-------|
| Host (operator) | 5000 msg/sec |
| Viewer (observer) | 500 msg/sec |

Sliding-window counter per WebSocket connection.

### State Storage for Late Joiners

| Data | Stored? | Purpose |
|------|---------|---------|
| Signal values | Yes | Bulk-applied on join via state_snapshot |
| Drive jog/stop states | No | Real-time commands only; not recovered on late join |
| Avatar positions | No | Transient, continuous stream |
| Drive positions | No | Continuous stream at 60 Hz |
| MU positions | No | Continuous stream at 50 Hz |

### Self-hosting

If you need to run your own relay (private network, on-prem deployments), check out the relay repo and follow its README. A typical run:

```bash
npm install
npm run build
npm start -- --port 7000

# Docker
docker build -t relay-server .
docker run -p 7000:7000 relay-server
```

Then set `relayUrl` in `multiuser-settings-store.ts` defaults (or via `settings.json`) to your relay endpoint.

---

## Unity Host (MultiplayerWEB.cs)

The Unity-side component that acts as the multiuser host.

### Inspector Properties

| Property | Type | Default | Description |
|----------|------|---------|-------------|
| **Connection** | | | |
| ConnectionMode | enum | LocalServer | `LocalServer` (host a WS server on `Port`) or `RelayClient` (connect outbound to a relay) |
| RelayServerUrl | string | (empty) | Relay endpoint — RelayClient mode only |
| **Server Settings** | | | |
| Port | int | 7000 | WebSocket listen port (LocalServer mode) |
| PlayerName | string | (empty) | Display name shown to other participants. Empty falls back to the `rv_player_name` PlayerPref. |
| PlayerColor | string | `#2196F3` | Hex colour of the local player's avatar |
| **Session** (read-only, runtime status) | | | |
| JoinCode | string | (empty) | 6-character alphanumeric room code — generated when hosting (LocalServer) or assigned by the relay (RelayClient) |
| ConnectedPlayers | int | 0 | Number of clients currently in the room |
| IsHosting | bool | false | True while actively hosting (server listening, or connected to the relay as host) |
| **Avatar / Sync rates** | | | |
| AvatarPrefab | GameObject | (none) | Remote player avatar template; must contain a Renderer. Falls back to a plain sphere when null. |
| AvatarUpdateRate | **float** | 20 | Hz for avatar broadcast |
| DrivesSyncRate | **float** | 60 | Hz for drive position broadcast |
| MUSyncRate | **float** | 50 | Hz for MU position broadcast |
| **Timeout / limits** | | | |
| HandshakeTimeoutSeconds | float | 5 | Disconnect clients that don't send `room_join` in time |
| MaxMessagesPerSecond | int | 200 | Per-client rate limit; excess messages are dropped with a warning |
| UseDrivePathTable | bool | false | Enable indexed `drive_sync_idx` (Opt 7) — not understood by the WebViewer client |

The three **Session** fields are `[ReadOnly]` status readouts, not settings — they
report the live session back into the inspector.

### Delta Detection Thresholds

| Component | Threshold | Description |
|-----------|-----------|-------------|
| Avatar position | 10 mm (`SqrMagnitude < 0.0001f`) | Skip broadcast if the camera barely moved |
| Avatar rotation | `Quaternion.Dot > 0.9999f` | Skip broadcast if the rotation barely changed |
| Drive position | `Mathf.Abs(delta) < 0.001f` | Skip the drive when its position changed by less than 0.001 drive units |
| MU position | 1 mm (`SqrMagnitude > 0.000001f`) | Skip the MU when it moved less than **1 mm** |

### Coordinate Conversion (Unity -> glTF/Three.js)

Unity is left-handed (Y-up), glTF is right-handed (Y-up):
- **Position**: negate X (`[-x, y, z]`)
- **Rotation**: negate Y and Z (`[qx, -qy, -qz, qw]`)

### Performance Optimizations

| # | Optimization | Impact |
|---|-------------|--------|
| 1 | GameObject path cache | Eliminates O(scene) lookups for signal/drive paths |
| 3 | Pre-computed MU paths (refresh every 2s) | Avoids GetFullPath at 50 Hz |
| 4 | Reusable grip HashSet | Avoids re-allocation every 2 seconds |
| 7 | Path table indexed sync | ~90 KB/s bandwidth savings at 5 browsers |
| - | StringBuilder reuse | Zero GC in hot broadcast paths |
| - | Struct PresenceEvent | Zero GC for main-thread event queue |

### Thread Safety

All WebSocket callbacks enqueue events to a `ConcurrentQueue<PresenceEvent>`. The main thread drains the queue in `Update()`. No Unity API calls are made from WebSocket threads.

---

## realvirtual WEB Client (multiuser-plugin.ts)

### Drive Map Building

On first `drive_sync` or `state_snapshot`, the plugin builds an O(1) lookup map:

```
_driveMap entries:
  "GLTF_Root/Robot/Axis1" -> drive    (full Three.js path)
  "Robot/Axis1"            -> drive    (Unity-compatible path, prefix stripped)
  "Axis1"                  -> drive    (name-only fallback)
```

Lookup: try full path first, fallback to last path segment.

### MU Sync Application

1. Index incoming MUs by path segment + name
2. Index local MUs by name
3. **Match**: update position/rotation, handle grip reparenting
4. **Create**: clone from Source template, add to scene
5. **Remove**: mark unmatched local MUs for removal

### Buffering Strategy

Drive and MU sync messages are buffered (latest-only). Applied in `onPreFixedUpdate()` **before** `drive.update()` runs, so interpolation starts from the correct position in the same frame.

### Avatar Rendering

- **Billboard**: Sprite with CanvasTexture (player icon + name + color border)
- **VR Controllers**: SphereGeometry (0.05m radius) shared across all VR avatars
- **Cursor Ray**: THREE.Line from origin to 50m along direction, auto-hides after 500ms
- **LOD**: Controllers hidden if avatar > 10m from camera
- **Lerp**: Frame-rate independent: `t = 1 - pow(1 - 0.25, dt * 60)` (identical at 30/60/120 fps)

Self-filtering uses the relay-assigned `targetSessionId` from a targeted snapshot,
never a display name. Until that ID is available (or if a server sends no targeted
snapshot), the client keeps roster entries visible rather than hiding namesakes.
The ID is cleared on disconnect so a reconnect can adopt its newly assigned ID.

### Reconnection

Fixed 2-second delay retry (not exponential). Phase 0 measured **2.3–2.5 seconds**
from client disconnect to rejoin and resumed drive sync, including a new snapshot.
These measurements used a scripted stand-in host and local/hosted relays, not Unity.
On transport disconnect:

1. Set status to `error`
2. Show "Connection lost -- reconnecting..." message
3. Restore local ownership and discard pending drive/MU state and stale avatars
4. Schedule reconnect after 2 seconds
5. On reconnect: send `room_join`; a present host supplies a new `state_snapshot`

Host loss does not close the browser connection or produce a dedicated "host gone"
signal. A known relay host leaving releases ownership via the roster/leave message;
it does not trigger browser reconnect or host takeover.

---

## Configuration & URL Parameters

### URL Parameters (Auto-Connect)

When these parameters are present, the multiuser plugin auto-joins on model load:

| Parameter | Aliases | Example | Description |
|-----------|---------|---------|-------------|
| `server` | `relay`, `multiuserServer` | `ws://192.168.1.5:7000` | Server/relay URL |
| `name` | `multiuserName` | `Alice` | Display name |
| `role` | `multiuserRole` | `operator` | User role |
| `joinCode` | `code` | `ABC123` | Room join code |
| `multiuserColor` | - | `#FF5722` | Avatar color |

**Priority**: URL params > localStorage settings > defaults.

### Persisted Settings (localStorage)

Key: `rv-multiuser-settings`

```json
{
  "enabled": true,
  "connectionMode": "local",
  "serverUrl": "",
  "relayUrl": "wss://download.realvirtual.io/relay",
  "displayName": "Browser",
  "role": "observer",
  "joinCode": ""
}
```

### Share Session Link

When connected, the MultiuserPanel shows a "Share Session Link" button that copies a URL containing:
- `?server=` (current server/relay URL)
- `?joinCode=` (current room code)
- `?doc=`, `?mode=`, `?project=` and `?projectUrl=` when present in the app URL
- Legacy `?model=`, `?scene=`, `?glb=` and `?option=` when present

Document IDs are copied verbatim, without deriving them from display names or paths.
The sender's name, color and role are not copied; the recipient can choose their own
name and joins as an observer by default.

Recipients clicking this link auto-join the same session.

---

## Microsoft Teams Integration

### Tab Configuration

When adding realvirtual WEB as a Teams tab, the admin configures:
1. **Model URL** -- GLB file to load (optional)
2. **Tab Name** -- Header text in Teams
3. **Relay Server URL** -- For automatic multiuser (optional)
4. **Join Code** -- Shared room code (optional)

The configuration page generates a `contentUrl` with all parameters. When team members open the tab, multiuser auto-joins if relay URL and join code are configured.

### Automatic User Name

In Teams context, the user's principal name (email prefix, e.g., `thomas` from `thomas@company.com`) is automatically injected as the display name via `?name=` URL parameter.

### Deployment

The Teams app package lives in the private repository `realvirtual-WebViewer-Private~`, under `teams-app/` (same folder name). Community users create their own manifest following Microsoft Teams requirements.

1. Set your domain and app ID in your `manifest.json`
2. Create `color.png` (192x192) and `outline.png` (32x32) icons
3. ZIP the manifest directory
4. Upload to Teams (sideload or admin center)
5. Configure CSP headers on CDN: `frame-ancestors https://teams.microsoft.com https://*.microsoft.com`

---

## Bandwidth & Performance

### Measured v1 Bandwidth (Phase 0, 2026-11-14)

Laser Welding V1 with a scripted stand-in host, 59 drives (40% moving), 51 MU
entries, nominal 30 Hz (observed 21–28 Hz), avatars at 10 Hz; 20-second measurement
windows on a busy development PC. These are stand-in measurements, not Unity benchmarks.

| Incoming stream | Per client, local relay | Per client, hosted relay |
|-----------------|-------------------------|--------------------------|
| mu_sync | ~253 KB/s | ~258 KB/s |
| drive_sync | ~64 KB/s | ~65 KB/s |
| avatar_broadcast | ~1.6 KB/s | ~1.6 KB/s |
| **Total** | **~319 KB/s** | **~324 KB/s** |

The measured total is **~320 KB/s per client**. `mu_sync` carries a complete list,
at approximately **175 bytes per MU entry**, about 9 KB per message in this run.
Outgoing avatar updates were ~8.4–8.5 KB/s per client. The former ~4 KB/s MU estimate
was incorrect. Five clients at ~320 KB/s would require ~1.6 MB/s of relay outgoing
bandwidth (extrapolation, not a five-client measurement). The web client does not
support the Unity path-table optimization.

### Zero-GC Hot Path

Unity side: reusable StringBuilder, struct PresenceEvent, pre-computed path caches.
Browser side: reusable Vector3/Quaternion temps, latest-only message buffering, cached player arrays.

---

## Sequence Diagrams

### Normal Session Flow

```
Browser A          Unity (Host)         Browser B
    |                   |                    |
    |--- room_join ---->|                    |
    |<-- room_state ----|                    |
    |<-- state_snapshot-|                    |
    |                   |                    |
    |<-- drive_sync ----|--- drive_sync ---->|
    |<-- mu_sync -------|--- mu_sync ------->|
    |                   |                    |
    |-- avatar_update ->|-- avatar_bcast --->|
    |<- avatar_bcast ---|<- avatar_update ---|
    |                   |                    |
    |-- signal_write -->|-- signal_write --->|  (operator only)
    |                   |                    |
    |-- room_leave ---->|                    |
    |                   |-- room_leave ----->|
```

### Late Joiner Recovery

```
Browser C              Unity (Host)
    |                       |
    |---- room_join ------->|
    |<--- state_snapshot ---|  (all signals, all drives, all players)
    |<--- room_state -------|  (updated player list)
    |<--- drive_sync -------|  (continuous from here)
    |<--- mu_sync ----------|  (continuous from here)
```

### Relay Mode Flow

```
Unity (Host)        Relay Server        Browser A        Browser B
    |                    |                  |                |
    |-- room_join ------>|                  |                |
    |<- room_state ------|                  |                |
    |                    |<-- room_join ----|                |
    |                    |--- room_state -->|                |
    |                    |--- state_snap -->|                |
    |                    |                  |                |
    |-- drive_sync ----->|-- drive_sync --->|                |
    |                    |-- drive_sync --->|--------------->|
    |-- mu_sync -------->|-- mu_sync ------>|                |
    |                    |-- mu_sync ------>|--------------->|
```

---

## File Reference

### Unity Side
| File | Purpose |
|------|---------|
| `Packages/io.realvirtual.professional/Runtime/MultiplayerWEB/MultiplayerWEB.cs` | WebSocket host, drive/MU/signal broadcast |
| `Packages/io.realvirtual.professional/Runtime/MultiplayerWEB/Avatar.prefab` | Remote player avatar template |
| `Packages/io.realvirtual.professional/Runtime/MultiplayerWEB/MultiplayerWeb.prefab` | Pre-configured MultiplayerWEB instance |

### realvirtual WEB Side
| File | Purpose |
|------|---------|
| `src/plugins/multiuser-plugin.ts` | Core multiuser logic, message handling, ownership |
| `src/core/engine/rv-avatar-manager.ts` | 3D avatar rendering, lerp, VR controllers |
| `src/core/hmi/MultiuserPanel.tsx` | Join/disconnect UI, player list, share link |
| `src/core/hmi/multiuser-settings-store.ts` | Settings persistence in localStorage |
| `src/core/hmi/settings/MultiuserTab.tsx` | Settings panel (enable, server, name, role) |
| `src/hooks/use-multiuser.ts` | React hook for multiuser state |
| `src/core/types/plugin-types.ts` | MultiuserPluginAPI interface |

### Relay Server
The relay server lives in its own repository (not in this realvirtual WEB repo). The hosted endpoint defaults to `wss://download.realvirtual.io/relay`.

### Teams Integration
| File | Purpose |
|------|---------|
| `public/teams-config.html` | Tab configuration page |
| `teams-app/manifest.json` in private repository `realvirtual-WebViewer-Private~` | Teams app manifest; community users create their own following Microsoft Teams requirements |
| `src/main.ts` | Teams SDK init, user name extraction |

### Tests
| File | Coverage |
|------|----------|
| `tests/rv-multiuser.test.ts` | Avatar manager, message handling |
| `tests/rv-multiuser-perf.test.ts` | 15-avatar performance, cache behavior |
| `tests/rv-multiuser-relay.test.ts` | Settings persistence, relay config |
