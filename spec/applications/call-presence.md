# Cordn Call Presence

- Status: Draft

## Abstract

This document defines call presence for `cordn` groups: which members are in a given call right now, so that a member who has not joined can see who is there. It is an application specification on top of [`live-signals.md`](live-signals.md) and shares the common rules of [`presence.md`](presence.md) §2. A client in a call says `join` with a live signal of kind `20002`, repeats it for as long as the call lasts, and says `leave` when it leaves. How calls are announced, joined, keyed and carried is out of scope.

## Specification

### 1. Overview

- Call presence is advisory and lossy. It MUST NOT be used to admit anyone to a call, to derive keys, or to decide that a call has ended.
- The rules in [`presence.md`](presence.md) §2 apply in full, with the reason for each given there: the required `g` and `session` tags, leases per session, envelope ids that do not repeat, leases measured from receipt, kinds that are never stored, and chats on several coordinators.

### 2. Call Presence Signal

A call presence signal is a live envelope of kind `20002` whose `state` is `join` or `leave`. It carries one more required tag:

- `["call", <call id>]` names the call. The id is defined by whatever announces the call, and is opaque here. It MUST be 1 to 256 characters long, counted in UTF-16 code units. The tag is required because a group can have more than one call, and a call that has just ended must not lend its members to the next one. The limit bounds what a receiver has to hold.

```json
{
  "id": "d81816082bef4731b2557e4534b5182bcef600d5d4da62c89d30b8fc72904cb5",
  "pubkey": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "created_at": 1700000000,
  "kind": 20002,
  "tags": [
    ["g", "group-alpha"],
    ["session", "V7c0mQ2xRk9_sLw4TzE-1A"],
    [
      "call",
      "7d1f0c52b8e94a36a1c5e2f7093b6d84c0a9e8f17b2d43568e1f9a0b3c4d5e6f"
    ],
    ["state", "join"]
  ],
  "content": "",
  "mls_sig": "<base64 MLS leaf signature>"
}
```

### 3. Sender Behavior

- Send `join` once connected to the call, and renew it about every 30 s for as long as the client stays in it.
- Send `leave` when the client leaves the call.
- Unlike presence and typing, renewal continues while the app is in the background: a person on a call is still in it with the screen off.
- While the connection to the call is lost and being re-established, a client SHOULD stop renewing without sending `leave`, and renew at once when it is back. A short interruption then goes unnoticed, and a long one lets the lease run out.

### 4. Receiver Behavior

- `join` gives the sending session a lease of 90 s **for that call id**. `leave` ends that session's lease for that call id and no other.
- A member is in a call while any of their sessions holds a lease for its id, and is counted once however many of their devices are in it. A `leave` from a laptop does not take the same member's phone out of the call.
- Clients that do not send live signals are not seen. A receiver that holds no lease for a call MUST NOT conclude that the call is empty.

### 5. Interoperability Requirements

Implementations MUST agree on the common rules of [`presence.md`](presence.md) §2, on kind `20002`, the `call` tag, the states `join` and `leave`, and the 90 s lease kept per call id.

## Security Considerations

The considerations of [`presence.md`](presence.md) apply. A member can claim to be in a call they are not in, or in one that does not exist: `mls_sig` proves who made the claim, not that it is true. Once a client has joined, it SHOULD prefer the participant list of the call itself.

## Rationale

- **Signals from the group, not from the media service.** Before joining, a client has no participant list of its own, and a media service may know participants only by pseudonyms. The group already knows its members, and a sealed signal tells them without telling the coordinator.
- **Live signals, not stored messages.** A stored heartbeat would leave a permanent row for every member every half minute, to be fetched by everyone who later catches up.
- **The timing of presence.** Being in a call changes about as often as being online does, so it uses the same renewal and lease.
