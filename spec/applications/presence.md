# Cordn Presence

- Status: Draft

## Abstract

This document defines presence for `cordn` groups: which members have a client open right now. It is an application specification on top of [`live-signals.md`](live-signals.md), which defines the envelope, sealing, attribution and transport. A client says `online` with a live signal of kind `20000`, repeats it while it stays online, and says `offline` when it goes. Receivers hold a short lease per sender in memory. Nothing is stored and the coordinator is unchanged.

Section 2 also states the rules shared by the three live-signal applications: presence, [`typing-indicators.md`](typing-indicators.md) and [`call-presence.md`](call-presence.md).

## Specification

### 1. Overview

- Presence is advisory and lossy. It MUST NOT carry correctness-critical meaning.
- The three applications use these kinds:

| Kind    | Application                                    | `state` values      | Renewed    | Lease             |
| ------- | ---------------------------------------------- | ------------------- | ---------- | ----------------- |
| `20000` | presence (this document)                       | `online`, `offline` | about 30 s | 90 s              |
| `20001` | [`typing-indicators.md`](typing-indicators.md) | `start`, `stop`     | about 8 s  | 30 s              |
| `20002` | [`call-presence.md`](call-presence.md)         | `join`, `leave`     | about 30 s | 90 s, per call id |

- `online`, `start` and `join` are **opening** states: they start or renew a lease. `offline`, `stop` and `leave` are **closing** states: they end it.

### 2. Rules Common to Presence, Typing and Call Presence

#### 2.1 Tags

| Tag       | Required     | Meaning                                                 |
| --------- | ------------ | ------------------------------------------------------- |
| `g`       | Yes          | The `gid` of the group the signal is posted to (§2.2)   |
| `session` | Yes          | The sender's session id (§2.3)                          |
| `call`    | Kind `20002` | The call id ([`call-presence.md`](call-presence.md) §2) |
| `state`   | Yes          | One of the two values the kind defines                  |

- Each required tag MUST appear exactly once, with exactly two elements. A signal with a missing, repeated or malformed required tag, or with a `state` its kind does not define, MUST be dropped. With one value per tag, no two receivers can read the same signal differently.
- An unknown extra tag MUST be ignored and MUST NOT cause the signal to be rejected. Otherwise no tag could ever be added without older clients losing the signal.
- Senders SHOULD write the tags in the order of the table. Receivers MUST NOT depend on the order.
- `content` is unused. Senders SHOULD leave it empty; receivers MUST ignore it.

#### 2.2 The `g` tag

`["g", <gid>]` MUST equal the `gid` of the delivery frame that carries the signal. A receiver MUST drop a signal where it does not.

The tag is not there for security: the sealing key and `mls_sig` already bind a signal to its group. It is there because tags are hashed into the envelope `id`. A client that tells several groups it is online does so within the same second, with the same `pubkey`, `kind`, `state` and `session`. Without `g`, all those envelopes would have one `id`. Signals dedupe by `id` ([`live-signals.md`](live-signals.md) §5), so a receiver who shares several of those groups with the sender would keep the first signal and drop the rest, and the sender would look offline in all but one group.

#### 2.3 The `session` tag

`["session", <id>]` names the running client that sent the signal. The id MUST be 1 to 64 characters from `A-Z a-z 0-9 _ -`. A client MUST generate it at random when it starts, use it on every signal it sends until it exits, and not reuse it afterwards.

Linked devices share one MLS leaf ([`multi-device.md`](multi-device.md)), so `mls_sig` proves which **member** sent a signal but cannot say which **device**. The session id does, and these rules rest on it:

- **Own echo.** The coordinator hands a client its own signals back. A signal with the client's own `pubkey` and its own session is that echo and MUST be ignored; this is what "own envelopes" means in [`live-signals.md`](live-signals.md) §5. A signal with its own `pubkey` and another session comes from a linked device: a client SHOULD keep its state, and MUST NOT present it as another person.
- **A lease per device.** Leases are kept per member and session. A member is online, typing or in a call while **any** of their sessions holds the lease for it, and is counted once. A closing state ends only the lease of the session that sent it. Closing a laptop therefore does not show its owner as offline, or as out of the call, while their phone is still there.
- **Distinct ids.** Two devices of one member that send the same state in the same second produce different envelope ids, so neither signal is dropped as a duplicate of the other.
- **Bounded state.** A receiver MUST bound the sessions it holds, because a member can invent any number of them, and SHOULD hold at most 8 per member per chat. When another arrives at the limit, the session heard from longest ago is dropped.

#### 2.4 Envelope ids do not repeat

Within one session, a sender MUST NOT use the same `created_at` second twice for one group, whatever the kind. If the clock has not moved past the last value used for that group, the sender uses that value plus one.

`created_at` has a resolution of one second. A person who starts, stops and starts typing again within a second would otherwise send a second `start` with the `id` of the first. Receivers would drop it as already seen and be left with the `stop`.

#### 2.5 Leases and renewal

- A lease runs from the moment the signal arrives, on the receiver's clock. `created_at` MUST NOT be used for expiry, as [`live-signals.md`](live-signals.md) §3.2 requires.
- An opening state starts the lease, or restarts it in full. A closing state ends it at once. Silence ends it when it runs out.
- A sender SHOULD vary each renewal interval by a random amount, 15 % either way being typical, so that members do not all post at the same moment.
- The renewal intervals in this document and its siblings are recommendations. Any interval well below the lease interoperates; the given ones let about two renewals in a row go missing before the state lapses.
- On connecting or reconnecting, a sender SHOULD send its current opening states at once: there is no replay, so nobody who missed them knows them.
- A closing state is best-effort and is sent once. It is sent only if an opening state went out before it, and SHOULD wait for the coordinator's answer to that opening state, so that it does not overtake it.
- A signal that fails to send is not queued or retried, and MUST NOT delay a stored message. The next renewal replaces it.
- State is held in memory only. It MUST NOT be persisted.

#### 2.6 Live kinds are never stored messages

Kinds `20000` to `29999` are reserved for live signals. A client MUST NOT send one through `msg_post`. One that arrives as a stored group message is read past: the cursor advances, and the message is not stored, not shown and not applied as live state. A stored copy would be replayed to every later reader, for whom "typing now" is long untrue.

#### 2.7 A chat on several coordinators

A client may present several `cordn` groups, each on its own coordinator, as one chat. For such a chat:

- A sender posts each signal to **one** of the groups, one whose coordinator supports live signals and is connected. `g` is that group's `gid`. If that coordinator becomes unreachable, the next renewal goes to another group.
- A receiver listens on **all** of the groups, and keeps the state under the chat, not under the group that carried the signal. A member is then shown once, and a renewal that arrives through another group renews the same lease.

One group is enough for members who are in all of them, and posting to every group would multiply the traffic. The cost is that a member who is in only some of the groups does not see signals posted to the others. A live signal is not a message copied to several groups: its `g`, sealing key and signature belong to the one group it was posted to.

### 3. Presence Signal

A presence signal is a live envelope of kind `20000` whose `state` is `online` or `offline`:

```json
{
  "id": "4ab7fd799ad59b68b8ad7c70f42b6a9e3192657cc605a9aa9c09b2274fc1ef2b",
  "pubkey": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "created_at": 1700000000,
  "kind": 20000,
  "tags": [
    ["g", "group-alpha"],
    ["session", "V7c0mQ2xRk9_sLw4TzE-1A"],
    ["state", "online"]
  ],
  "content": "",
  "mls_sig": "<base64 MLS leaf signature>"
}
```

### 4. Sender Behavior

- Send `online` when the client becomes active, and renew it about every 30 s.
- Send `offline` on a clean teardown: when the app leaves the foreground, the client disconnects, or the user turns presence off.
- Clients SHOULD send presence only while the app is in front of the user. A process running in the background says nothing about the person.
- Clients SHOULD send presence only to chats used recently, 20 being a typical limit, and send `offline` to a chat that falls off that list. Every chat costs one post per renewal against the coordinator's rate limits, which stored messages share.

### 5. Receiver Behavior

- `online` gives the sending session a lease of 90 s. `offline` ends it.
- A member is online while any of their sessions holds a lease (§2.3).
- The absence of a lease MUST NOT be presented as proof that a member is offline. They may use a client without presence, have turned it off, or not have opened this chat recently.

### 6. Interoperability Requirements

Implementations of any of the three applications MUST agree on the common rules in §2: the required tags and their form, the tolerance for unknown tags, leases kept per session, envelope ids that do not repeat, leases measured from receipt, and live kinds that are never stored messages. Implementations of presence MUST also agree on kind `20000`, its states `online` and `offline`, and the 90 s lease.

## Security Considerations

These apply to all three applications, in addition to [`live-signals.md`](live-signals.md) §6.

- **Replay by the coordinator.** A coordinator can keep a sealed signal and deliver it again. While the epoch lasts it still opens and verifies, and only the receiver's memory of seen ids stops it. That memory is finite and is lost on restart, so an old signal can later be accepted once more: a replayed opening state shows a member for one more lease, a replayed closing state hides one until their next renewal. A receiver MAY drop a signal whose `created_at` is far from its own clock to narrow this. That is a check on arrival only; it MUST NOT set or shorten a lease. It should allow for clocks that are wrong, and for `created_at` running slightly ahead under §2.4.
- **No order between frames.** Live frames are unordered. An opening state that arrives after the closing state sent later shows for one lease, then lapses.
- **What members learn.** Members of the group see when a person is active, and session ids let them count that person's running clients. A random id that is never stored keeps one run from being linked to the next. Clients SHOULD let the user turn presence and typing off.
- **What the coordinator learns.** It cannot read a signal, but regular posts show that a client is active. Kinds can be guessed from their rhythm.

## Rationale

- **Leases with an explicit end.** A lease alone copes with crashes and lost signals but leaves a member shown for up to 90 s after leaving. The closing state makes the usual case immediate, and the lease covers the rest.
- **Tags the primitive does not require.** The primitive needs neither `g` nor `session`, since it binds the group and the member by other means. These applications add them for what the primitive leaves open: ids that differ between groups, and devices that differ within a member (§2.2, §2.3). A receiver could also dedupe by `gid` and `id` together, but a sender cannot know that it does. With `g` in the envelope, both kinds of receiver work.
- **One set of common rules.** The three applications differ in kind, states and timing only. Stating the rest once keeps them from drifting apart.
