# Cordn Live Group Signals

- Status: Draft

## Abstract

This document defines the generic primitive for transient, non-persistent live signals within a `cordn` group. Signals ride the coordinator's existing CEP-41 fanout as opt-in live frames: they are never stored, never replayed, and never consume or advance a per-group cursor. Payloads reuse Nostr-shaped JSON envelopes ([`spec/02.md`](../02.md)) sealed under the current MLS exporter key ([`spec/03.md`](../03.md)), with sender attribution added by an MLS leaf-key signature. All live state lives on clients and is renewed by heartbeats; the coordinator remains stateless and content-opaque. Concrete use cases (such as typing indicators, presence, or call state) are defined by separate application specifications that build on this primitive.

## Specification

### 1. Overview

- Coordinators gain one transient write method, a batched variant of it, and an opt-in live frame on existing group-message subscriptions (§2).
- Live frames have no cursor and are never persisted. Existing durable message, fetch, and cursor semantics are unchanged.
- A live payload is a sealed Nostr-shaped envelope with an `mls_sig` proof (§3). It is **not** an MLS application message and MUST NOT alter MLS group state or ratchet generations.
- Application specifications define what kinds, tags, states, and state transitions mean. This primitive assigns no use-case kinds or tags.
- Clients derive application state from signed signals plus heartbeat leases measured on local receipt time (§5). The coordinator stores no live state and enforces no TTL.
- Signals are advisory and lossy. They MUST NOT carry correctness-critical operations.

### 2. Coordinator Surface

#### 2.1 `msg_post_live`

Input (`gid` and `msg_64` validated as in `msg_post`):

```typescript
{ gid: string, msg_64: string }
```

Output:

```typescript
{ gid: string, at: number }
```

- The coordinator treats `msg_64` as opaque bytes. It MUST NOT persist them, allocate or advance a cursor, update group routing, or expose them through `msg_fetch_many`.
- The coordinator fans the record out to active subscriptions for `gid` that requested live frames (§2.3). With no such subscriber the signal is simply discarded; posting still succeeds.
- The response carries no cursor. `at` is the coordinator receipt time in milliseconds.
- The same inbound validation, byte accounting, and rate limits as `msg_post` apply.

#### 2.2 `msg_post_live_many`

Clients that maintain state across many groups (for example periodic heartbeats for every watched group) batch several live signals into one call.

This method is OPTIONAL for a coordinator. A client reads the coordinator's tool list (`tools/list`) and, where `msg_post_live_many` is not in it, posts each signal with `msg_post_live` instead.

Input:

```typescript
{ signals: Array<{ gid: string, msg_64: string }> }
```

Output:

```typescript
{ signals: Array<{ gid: string, at: number }> }
```

- Each item is validated exactly as in `msg_post_live`; at most 500 items are accepted, and the combined decoded payload bytes across the batch MUST NOT exceed 1 MiB (the single-payload limit). A group MAY appear more than once in one batch (for example two different application signals for the same group).
- Validation is all-or-nothing: if any item is invalid the call fails and no item is fanned out.
- A valid batch has exactly the semantics of posting each item individually with `msg_post_live`: opaque bytes, no persistence, cursor, or routing changes, best-effort fanout to `include_live` subscribers of each item's `gid`, and success when no subscriber is listening. Response entries mirror the input order and share one `at` receipt time for the batch.
- Inbound byte accounting covers the entire batch. A batch call consumes a single request against per-caller call rate limits, the same way one `msg_post` counts as one request.
- There is no durable batch write method. Durable posts carry per-group cursors and ordering; mixing them into a best-effort transient surface would force cursor and partial-failure semantics onto live signals. A future durable batch, if needed, is a separate core addition.

#### 2.3 Subscriptions and live frames

`msg_sub_many` accepts one additional optional input flag:

```typescript
{ groups: ..., include_live?: boolean }
```

`include_live` defaults to `false`. When `true`, the coordinator MAY deliver live frames for the requested groups on the same newline-delimited JSON CEP-41 stream. Durable records are unchanged; live frames are distinct records with no cursor:

```json
{"cursor":1,"gid":"g","msg_64":"AAEC","at":1}
{"live":true,"gid":"g","msg_64":"AAEC","at":1}
```

- Live frames MUST NOT be sent to subscribers that omitted `include_live` or requested a different `gid`.
- Live frames MUST NOT be replayed on subscribe and MUST NOT appear in backlog fetches.
- A live frame for a group MUST NOT be delivered before that group's replayed backlog. The coordinator MAY simply drop live frames that arrive during replay; buffered live frames, if any, are emitted only after replay completes.
- Delivery is best-effort: no acknowledgement per subscriber, no ordering guarantee beyond the above, and slow subscribers may miss frames without affecting the stream.
- Clients that do not know live frames never receive them. A client MAY discover coordinator support from the tool list/schemas.

### 3. Payload Format

#### 3.1 Sealing

`msg_64` is the base64 of a `SealedPayload` defined by [`spec/03.md`](../03.md) §4: ChaCha20-Poly1305 with the per-epoch MLS exporter key (`label "cordn"`, `context "group-payload"`, 32 bytes), 12-byte random nonce, empty AAD. The plaintext is the UTF-8 JSON live envelope (§3.2).

- Senders seal under the exporter secret of their current epoch.
- Receivers only attempt decryption under the current epoch key. A live frame that cannot be opened MUST be dropped silently; it MUST NOT create a sync issue, poison state, advance a cursor, or set unopened/stale markers. Heartbeats make missed frames self-healing.

#### 3.2 Envelope

A live envelope reuses the NIP-01 field model of [`spec/02.md`](../02.md) and adds one authentication field. `kind`, `tags`, and `content` are defined by the application specification using the primitive; the example values below are placeholders:

```json
{
  "id": "<NIP-01 event hash>",
  "pubkey": "<stable member pubkey>",
  "created_at": 1700000000,
  "kind": "<application-defined integer>",
  "tags": [["<application-tag>", "<value>"]],
  "content": "",
  "mls_sig": "<base64 MLS leaf signature>"
}
```

- `id` MUST be derived from the six standard fields using NIP-01 event serialization; receivers MUST recompute and reject a mismatch.
- `pubkey` MUST equal the stable identity bound to the sender's MLS credential, as in [`spec/02.md`](../02.md).
- `sig` MUST NOT be present. `mls_sig` MUST be present and is defined below — it is an MLS leaf signature, not a NIP-01 Schnorr signature.
- `created_at` is sender wall-clock metadata. It MUST NOT be used for expiry, ordering, or authorization.
- `kind` and application tags carry no meaning in this primitive; application specifications MUST define their required values and validation.
- Unknown top-level fields MAY be ignored; unknown extension tags MUST be ignored (§4).

#### 3.3 Attribution

Receivers attribute a live envelope through the sender's MLS leaf signature key:

1. Locate the current group member whose BasicCredential identity equals `envelope.pubkey`. Reject if there is no such member.
2. Verify `mls_sig` with that leaf's signature key using the MLS labeled-signature operation with label `"cordn-live-signal-v1"` and content equal to the UTF-8 bytes of `JSON.stringify([gid, id])` (no whitespace).
3. Reject the signal if verification fails.

Senders sign with their own current leaf signature key (`getOwnSignatureKeyPair` in `ts-mls`). In multi-device groups the shared leaf key attributes the **member identity**, not the device; application specifications may define additional session-level distinctions. Current-membership lookup plus current-epoch sealing rejects removed members and stale-epoch frames.

### 4. Envelope Binding and Application Definitions

Live signals are a primitive. This specification assigns no kind numbers, required application tags, state values, or payload semantics. Each use case MUST be defined in its own application specification, which defines:

- the `kind` value(s) it uses,
- required and optional tags and their allowed values,
- how `content` is interpreted, if at all,
- how signals establish, renew, clear, and aggregate client-side state.

The generic envelope layer validates:

- `id` MUST match the NIP-01 hash of the six standard fields.
- `sig` MUST NOT be present; `mls_sig` MUST verify against the current group member leaf matching `pubkey` (§3.3), using the delivery frame's `gid` in the signed content.
- Group association comes from the delivery frame's `gid`, the current-epoch sealing key, and the signed content; no envelope tag is required by this primitive.
- Application-specific tag and state validation happens after envelope validation and belongs to the application specification.

Malformed, unopenable, unauthenticated, or misplaced live signals MUST be rejected or ignored. Receivers MUST ignore a tag they do not recognize and MUST NOT reject the signal because of it. Unknown kinds MAY be ignored.

### 5. Heartbeats and State

The coordinator holds no live state and no TTL. Each client maintains in-memory state derived from received signed signals according to the owning application specification, keyed by the identities and sessions that specification defines, and expires it locally.

- **Leases**: expiry deadlines are measured from local receipt time of each renewing signal, not `created_at`. Each renewing signal resets its lease; an explicit clear signal defined by the application specification clears it immediately. Signals dedupe by envelope `id`; own envelopes are ignored.
- **Application-defined lifecycle**: each application specification defines which signals renew or clear state, heartbeat cadence, lease duration, and how multiple sessions of one member aggregate.
- **Late joins and loss**: there is no replay. A new subscriber sees current state after the next heartbeat round. Clients SHOULD emit their current state immediately on connect when the application has current state to advertise. On reconnect or resume from suspension, clients SHOULD discard expired leases (or clear live state and wait for fresh heartbeats).
- **Coalescing**: clients SHOULD coalesce all due signals for a tick — across groups and across kinds for the same group — into one `msg_post_live_many` call rather than posting each signal separately.
- Heartbeats continue indefinitely, so long-lived application state stays live solely through renewal; there is no coordinator-side maximum age.

### 6. Security Considerations

- **Confidentiality and authorship**: only current epoch members can open a live payload; `mls_sig` verified against a current member leaf binds the declared `pubkey` to that member. `gid` is bound into the current-epoch sealing key and the signed content, preventing cross-group replay.
- **No MLS side effects**: dropping, replaying, or forging live traffic cannot corrupt MLS state or durable history; malformed or unopenable live frames are ignored.
- **Metadata**: the coordinator sees `gid`, size, timing, and caller transport identity, but no content, kinds, or group identities. Relays see coordinator-addressed request traffic. Heartbeats add regular activity metadata; clients SHOULD jitter intervals and MAY omit heartbeats for groups not being watched.
- **Abuse**: live fanout amplifies sender traffic by subscriber count. Coordinators SHOULD apply tighter live rate limits where policy allows; clients SHOULD bound application-defined per-member state as described by the owning application specification.

### 7. Interoperability Requirements

Implementations MUST agree on:

- `msg_post_live` input/output, `msg_post_live_many` input/output where a coordinator offers that optional method (including batch caps and single-request rate accounting), and the `include_live` subscription flag/frame shape (§2)
- no storage, replay, or cursor for live frames (§2, §1)
- sealed payload format and current-epoch key derivation (§3.1)
- the live envelope fields, NIP-01 `id`, the `mls_sig` field, the `"cordn-live-signal-v1"` labeled-signature content `JSON.stringify([gid, id])`, and current-member leaf verification (§3, §4)
- that kinds, tags, state values, and payload semantics are defined by application specifications rather than this primitive (§4)
- heartbeat/lease semantics and the distinction that live signals are advisory and lossy (§5)

An implementation MUST reject or ignore malformed, unopenable, unauthenticated, or misplaced live signals.

### 8. Rationale

- **Coordinator fanout instead of Nostr ephemeral events.** Routing through the coordinator keeps the privacy model: sealed payloads go to the coordinator identity over the existing CEP-41 stream, with no relay-visible group routing.
- **No cursor for live frames.** Cursors define fetch progression over the persistent stream. Advancing them for unpersisted records creates unfetchable holes, requires persisting the counter anyway, and breaks client assumptions that a cursor jump means missed durable traffic.
- **No MLS application messages.** MLS app messages consume ratchet generations and assume ordered delivery; offline members missing them can corrupt group state or future sends. Sealing with the epoch exporter key keeps confidentiality and epoch rotation without touching MLS state.
- **MLS leaf signatures, not Nostr signatures.** The leaf key is already local (no user signer interaction per signal) and its public key is already known to all members; attribution is proved against current membership for free and rotates with the group. `sig` is avoided because its Nostr meaning (BIP-340 by `pubkey`) would be wrong.
- **Heartbeats, not coordinator state.** Live state is necessarily lossy; receiver-side leases detect silence without storage or coordinator TTLs. Renewal has no duration cap, so long-lived state behaves naturally, and explicit clear signals only accelerate convergence.
- **Application-defined kinds and tags.** Reusing Nostr's kind/tag model keeps the primitive feature-neutral; each use case owns its kind numbers, tags, validation, and semantics in its own application specification, preventing accidental mixing with durable chat content.
- **A live-only batch method.** Heartbeats for many groups otherwise require one request round trip per group; batching amortizes transport and keeps multi-group heartbeats within per-caller rate limits. Keeping the batch live-only avoids dragging cursor allocation and partial durable-write semantics into the transient surface, and leaves any future durable batch free to define its own guarantees.
