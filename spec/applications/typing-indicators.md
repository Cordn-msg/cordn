# Cordn Typing Indicators

- Status: Draft

## Abstract

This document defines typing indicators for `cordn` groups: which members are composing a message right now. It is an application specification on top of [`live-signals.md`](live-signals.md) and shares the common rules of [`presence.md`](presence.md) §2. A client says `start` with a live signal of kind `20001`, repeats it while the user keeps composing, and says `stop` when they are done. Nothing is stored and the coordinator is unchanged.

## Specification

### 1. Overview

- Typing is advisory and lossy. It MUST NOT carry correctness-critical meaning.
- A signal says only that a member is typing. It MUST NOT carry any of the text.
- The rules in [`presence.md`](presence.md) §2 apply in full, with the reason for each given there: the required `g` and `session` tags, leases per session, envelope ids that do not repeat, leases measured from receipt, kinds that are never stored, and chats on several coordinators.

### 2. Typing Signal

A typing signal is a live envelope of kind `20001` whose `state` is `start` or `stop`:

```json
{
  "id": "c72c14686e0d0c6dd543bff9903a590259513ba221b115b209d75a912994ab7f",
  "pubkey": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "created_at": 1700000000,
  "kind": 20001,
  "tags": [
    ["g", "group-alpha"],
    ["session", "V7c0mQ2xRk9_sLw4TzE-1A"],
    ["state", "start"]
  ],
  "content": "",
  "mls_sig": "<base64 MLS leaf signature>"
}
```

### 3. Sender Behavior

- Send `start` at the user's first edit that leaves the message box non-empty, and renew it about every 8 s while they keep composing. One spell of typing is one lease, not a signal per keystroke.
- Send `stop` when the message is sent, when the box is cleared, and when the user leaves the chat or the app leaves the foreground.
- Clients SHOULD also send `stop` after a few seconds without an edit, 5 s being typical, so that an abandoned draft does not count as typing.
- Only the user's own edits count. A restored draft, or text the client itself puts in the box, MUST NOT send `start`.

### 4. Receiver Behavior

- `start` gives the sending session a lease of 30 s. `stop` ends it.
- A member is typing while any of their sessions holds a lease. A `stop` from one device leaves the indicator up while another of that member's devices is still composing.
- A receiver MAY hide a member's indicator when a stored message from them arrives. The message and the `stop` that follows it travel separately, and without this the indicator can outlive the message for a moment.
- Clients MUST NOT show the user their own typing, including typing on a linked device ([`presence.md`](presence.md) §2.3).

### 5. Interoperability Requirements

Implementations MUST agree on the common rules of [`presence.md`](presence.md) §2, on kind `20001`, its states `start` and `stop`, and the 30 s lease.

## Security Considerations

The considerations of [`presence.md`](presence.md) apply. In particular, frames are unordered: a `start` that arrives after its `stop` shows the member as typing for one lease, at most 30 s.

Typing signals tell the group when someone began to write, including messages they never sent. Clients SHOULD let the user turn them off separately from presence.

## Rationale

- **A shorter lease than presence.** An indicator that is wrong for 90 s misleads; one that is wrong for 30 s is tolerable. Renewing about every 8 s lets a few signals in a row go missing before the indicator lapses.
- **Typing per device.** Without a session id, a member's typing state is shared by all their devices, and one device's `stop` hides the indicator while another is still composing, until its next renewal. The `session` tag removes that flicker, at the cost of a small, bounded amount of state.
