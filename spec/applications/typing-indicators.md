# Cordn Typing Indicators

- Status: Draft

## Abstract

This document defines typing indicators for `cordn` groups as an application profile on top of [`live-signals.md`](live-signals.md). A composing member advertises that activity with a sealed, MLS-leaf-signed live signal; receivers maintain a short client-side lease and expose a member-level indicator. The coordinator is unchanged: typing signals are opaque live frames that are never stored, replayed, or given cursors. Composer UX and rendering are client concerns.

## Specification

### 1. Overview

- A typing indicator is advisory and lossy. It MUST NOT carry correctness-critical meaning.
- Typing uses live-signal kind `20001` with a `state` tag. There is no session tag or group tag; group association follows live-signals. Typing state is member-level within a group.
- Receivers derive typing state from live `start` signals and local receipt time. An explicit `stop` clears it immediately; if `stop` is lost or omitted, the local lease expires.
- Envelope format, sealing, signatures, coordinator methods, live frames, and generic heartbeat/lease mechanics are defined by [`live-signals.md`](live-signals.md) and [`spec/03.md`](../03.md).

### 2. Signal Definition

A typing signal is a live-signal envelope with:

- `kind`: `20001`
- `tags`:
  - `["state", "start"]` or `["state", "stop"]` — present exactly once with exactly two elements.
- `content`: unused. Senders SHOULD use an empty string; receivers MUST ignore it.

Group association comes from the live frame's `gid`, the current-epoch sealing key, and the signed content; typing signals carry no group tag.

`start` establishes or renews the member's typing state. `stop` clears it immediately. Typing signals carry no session identifier; an unknown extra tag MAY be ignored. A typing signal with malformed or missing required tags is rejected or ignored.

### 3. Sender Behavior

- Emit `start` when the local user begins composing a message, and repeat `start` as a heartbeat while composing remains active.
- Emit `stop` best-effort when composing ends: on sending the message, clearing the draft, blurring or closing the composer, or stopping the group watch. On clean disconnect, send `stop` when practical.
- A failed live send MUST NOT block sending the durable message or change local composer state.
- Seal and sign with the current MLS epoch. After an epoch change, the next signal uses the new epoch; receivers drop stale-epoch frames.
- Clients SHOULD coalesce due typing signals with other due live signals across groups and kinds into one `msg_post_live_many` call.
- Do not emit typing signals for history replay or programmatic state changes. On reconnect, if the local composer is still actively composing, emit a fresh `start`.

### 4. Receiver Behavior

- Open and authenticate frames through the live-signals path, then validate the typing tags above. Ignore own signals, unknown kinds, malformed frames, and unopenable or unauthenticated frames.
- Maintain in-memory typing state per group keyed by member pubkey. A `start` sets the member's typing deadline from local receipt time; a `stop` removes it.
- A member is typing while their deadline is in the future. Expiry timers clear expired entries; duplicate envelope ids are ignored per live-signals.
- Receiving a durable message from a member does not by itself change protocol typing state. Clients MAY hide the indicator immediately in their UI.
- Clear a group's typing state when its watch ends, on reconnect/resume, or when the member is removed from the group.
- Typing state MUST NOT be persisted, replayed, exposed as durable history, or cause sync issues or cursor movement.

### 5. Heartbeats and Leases

- Renewal uses the generic live-signals heartbeat model measured from local receipt time, not `created_at`.
- Exact intervals and lease durations are implementation choices. A typical starting point is renewing about every 10 seconds while composing and expiring after about 30 seconds, with jitter; renewal should be comfortably faster than expiry so a few lost signals do not flicker the indicator.
- Repeated `start` signals refresh the lease. `stop` is the fast path; lease expiry is the fallback when `stop` is lost or the sender disappears.
- Heartbeats have no duration cap while composing continues; long composing sessions stay visible solely through renewal.

### 6. Multi-Device Behavior

Typing indicators are member-level, not device-level. Multiple devices of one member update the same typing state: any device's `start` keeps the member typing, and any device's `stop` clears the member-level indicator. If another device is still composing, its next heartbeat restores the indicator. This brief flicker is acceptable for advisory typing state and avoids per-session bookkeeping; clients MUST NOT require a session tag for typing signals.

### 7. Security and Abuse

- Only current-epoch group members can open or authenticate typing signals; attribution and signature verification follow live-signals and [`spec/03.md`](../03.md).
- Typing signals contain no message content and never alter MLS group state or durable history.
- Because typing state is keyed only by member, state size is naturally bounded by group membership.
- Clients SHOULD rate-limit and coalesce outgoing typing signals and drop malformed or extraneous traffic silently.

### 8. Interoperability Requirements

Implementations MUST agree on:

- kind `20001`
- required tag `state` with values `start` and `stop`
- member-level typing state with local receipt-time leases, best-effort `stop` clearing, and lease expiry fallback
- no persistence, replay, cursor movement, or coordinator-side typing state; all envelope, sealing, signature, and fanout behavior follows [`live-signals.md`](live-signals.md)

### 9. Rationale

- **Heartbeat plus explicit `stop`.** Heartbeat lease expiry alone would handle crashes and lost signals, but a clean stop would leave a ghost indicator until expiry. `stop` makes normal UX immediate while the lease still provides fallback.
- **No session identifier.** Users see whether a member is typing, not which device is typing. Member-level state needs no per-session bookkeeping and is bounded by membership; a multi-device `stop` flicker is acceptable for an advisory indicator.
- **Kind `20001`.** The signal uses the Nostr ephemeral kind convention for live signals, leaving room for sibling application profiles such as presence or call state to allocate their own kinds.
