# Cordn Group Payments

- Status: Draft

## Abstract

This document defines how members of a `cordn` group send value to each other inside the group, as sealed application messages. Two payment forms are defined: Cashu ecash tokens carried in a Nostr-shaped envelope modelled on [NIP-61](https://github.com/nostr-protocol/nips/blob/master/61.md) nutzaps, and LNURL-withdraw links ([LUD-03](https://github.com/lnurl/luds/blob/luds/03.md)) attached to a message. Both ride the existing durable message path of [`spec/02.md`](../02.md); the coordinator gains no methods and stays content-opaque. Cashu tokens are the default form for paying one member; LNURL-withdraw links are for open, first-come payouts to the group.

## Specification

### 1. Overview

- A payment is a durable group application message. Its envelope follows [`spec/02.md`](../02.md): NIP-01 field model, no `sig`, `pubkey` equal to the MLS-authenticated sender identity.
- Payment data is bearer data. Anyone who can open the envelope can try to redeem an unlocked token or an LNURL-withdraw link. This specification therefore separates:
  - **addressed payments** (§3): Cashu proofs locked to one recipient key with [NUT-11](https://github.com/cashubtc/nuts/blob/main/11.md) P2PK, redeemable only by that recipient;
  - **open payments** (§4): LNURL-withdraw links (or unlocked Cashu tokens) that any member may claim, first come first served.
- Members advertise where they accept ecash with an in-group payment info envelope (§2).
- Coordinators, relays, and Blossom servers play no part in payments. Mints and LNURL servers are contacted directly by the sending and receiving wallets.
- Nothing in this specification moves MLS state, cursors, or group metadata.

### 2. Payment Info (kind `10019`)

A member MAY publish payment info inside the group as an envelope of `kind: 10019`, reusing the NIP-61 tag model:

```json
{
  "kind": 10019,
  "tags": [
    ["mint", "https://mint.example.com", "sat"],
    ["pubkey", "02<compressed secp256k1 P2PK pubkey, hex>"]
  ],
  "content": ""
}
```

- `mint` tags (one or more) list mint URLs the member accepts, followed by the units accepted at that mint. Senders MUST use one of these mints for addressed payments.
- Exactly one `pubkey` tag carries the P2PK key proofs are locked to. It MUST NOT be the member's Nostr account key or MLS signature key; it is a wallet key held by the member's wallet.
- NIP-61 `relay` tags have no meaning inside a group and MUST be omitted.
- The latest `kind: 10019` envelope per member identity (by MLS delivery order, not `created_at`) replaces earlier ones. A member clears payment info by posting one without `pubkey`.
- Payment info is group-scoped. A member MAY advertise different mints and keys in different groups; clients SHOULD default to a fresh P2PK key per group to avoid linking a member across groups at the mint.
- A client MAY fall back to the member's public NIP-61 `kind: 10019` when an account identity proof ([`account-identity-proof.md`](account-identity-proof.md)) binds the member to a Nostr account and no in-group payment info exists. Clients MUST show the user that the public fallback links the payment to that account.

### 3. Addressed Cashu Payment (kind `9321`)

A member pays another member with an envelope of `kind: 9321`:

```json
{
  "kind": 9321,
  "tags": [
    ["proof", "{\"amount\":1,\"C\":\"02…\",\"id\":\"…\",\"secret\":\"[\\\"P2PK\\\",{…}]\",\"dleq\":{…}}"],
    ["u", "https://mint.example.com"],
    ["unit", "sat"],
    ["p", "<recipient member identity>"],
    ["e", "<referenced envelope id>"]
  ],
  "content": "Thanks for the write-up"
}
```

- One `proof` tag per Cashu proof, each the JSON of a single proof as defined by [NUT-00](https://github.com/cashubtc/nuts/blob/main/00.md).
- Exactly one `u` tag with the mint URL. It MUST be one of the recipient's advertised mints (§2).
- `unit` is OPTIONAL and defaults to `sat`.
- Exactly one `p` tag with the recipient's member identity (the identity bound to their MLS credential, [`spec/00.md`](../00.md)).
- An `e` tag is OPTIONAL and references the envelope `id` the payment is attached to ([`spec/02.md`](../02.md) §7), e.g. tipping a message. A `k` tag MAY carry that envelope's kind.
- `content` is an OPTIONAL plain-text comment.

Locking:

- Every proof MUST be a NUT-11 P2PK proof whose locking key equals the recipient's advertised `pubkey` (§2).
- Senders SHOULD set a NUT-11 `locktime` with a `refund` key they control, so unclaimed value returns to them. Clients SHOULD default to a locktime of at least 7 days.
- Proofs SHOULD carry [NUT-12](https://github.com/cashubtc/nuts/blob/main/12.md) DLEQ proofs. Receivers SHOULD verify DLEQ against the mint's keyset before showing the payment as valid, so that validity is checked without contacting the mint.

Receiving:

- A receiver MUST verify that the envelope passed [`spec/02.md`](../02.md) authorship checks, that `p` is their own identity, that `u` is one of their mints, and that each proof is locked to their advertised key.
- The receiver redeems by swapping the proofs at the mint, signing with the P2PK key. Redemption timing is the receiver's choice; clients MAY batch redemptions to weaken timing correlation (§6).
- Any member MAY check whether proofs are still unspent with [NUT-07](https://github.com/cashubtc/nuts/blob/main/07.md) and show the payment as claimed or open. This reveals the proofs' `Y` values to the mint and SHOULD NOT be done automatically by every member.
- A payment that fails validation MUST be shown as invalid or not shown; it MUST NOT affect group synchronization.

### 4. Open Payments

#### 4.1 LNURL-withdraw

Any envelope MAY carry one `lnurlw` tag:

```json
["lnurlw", "<bech32 LNURL or lnurlw:// URL>", "<maxWithdrawable msat>", "<uses>"]
```

- The URL resolves to a LUD-03 `withdrawRequest` operated by the sender or their wallet service.
- The amount and use count are display hints only. Clients MUST take the actual limits from the `withdrawRequest` response.
- Clients MUST show the LNURL service domain before contacting it and MUST NOT contact it automatically on display.
- The link is claimable by any member who can open the envelope, including members who join later and receive history through multi-device or history sync. Clients MUST label it as an open, first-come payout, not as a payment to one person.
- Resolving and claiming the link discloses the claimant's network location (or their wallet service) and their invoice to the LNURL service.

#### 4.2 Unlocked Cashu tokens

A `kind: 9321` envelope without a `p` tag and with proofs that are not P2PK-locked is an open Cashu payout. The first member to swap the proofs at the mint receives the value. Clients MUST label it like §4.1. Senders SHOULD prefer §3 whenever a single recipient is intended.

### 5. Processing Flow

Sending an addressed payment:

1. Read the recipient's latest in-group `kind: 10019` (§2). Without one, offer the public fallback (§2) or an open payment (§4), or decline.
2. Mint or swap proofs at one of the recipient's mints, locked to their `pubkey`, with DLEQ and, by default, a locktime and refund key.
3. Post the `kind: 9321` envelope as a normal durable group message.

Receiving: validate (§3), show amount, sender, mint, and comment, redeem when the user or the wallet decides, and optionally react with a `kind: 7` envelope referencing the payment `id`.

### 6. Security Considerations

- **Bearer risk.** Without P2PK, everyone who can decrypt the message can spend it, including every device of every member, and later members who receive history. Addressed payments MUST be locked (§3).
- **Mint trust.** Cashu mints are custodial. A mint can refuse redemption or fail. Clients SHOULD show the mint URL on every payment and SHOULD let users restrict accepted mints (§2).
- **Metadata.** The coordinator sees message size and timing only. A mint sees minting and redemption timing, amounts, and the P2PK key; combined with coordinator-side timing this can correlate a group post with a mint swap. Per-group P2PK keys (§2), delayed or batched redemption, and common denominations reduce this.
- **Privacy of open payouts.** LNURL-withdraw services learn the claimant's invoice and network path (§4.1).
- **Phishing.** `u` and `lnurlw` values are sender-supplied URLs. Clients MUST show them and MUST only contact `https` URLs (or `.onion` over Tor).
- **Refunds.** A sender who sets a locktime can reclaim unredeemed proofs after it passes. Receivers SHOULD redeem before the locktime; clients SHOULD show it.

### 7. Interoperability Requirements

Implementations MUST agree on:

- `kind: 10019` payment info inside groups: `mint` and `pubkey` tags, no `relay` tags, latest-per-member by delivery order (§2)
- `kind: 9321` payment envelopes: one `proof` tag per NUT-00 proof, one `u` tag, optional `unit`, `p` for addressed payments, optional `e`/`k` references (§3)
- P2PK locking to the recipient's advertised key for addressed payments (§3)
- the `lnurlw` tag shape and that its amount fields are hints only (§4.1)
- that payments do not change MLS state, cursors, or coordinator behaviour (§1)

### 8. Rationale

- **Reuse NIP-61 shapes.** `kind: 9321` and `kind: 10019` are already implemented by Nostr Cashu wallets; reusing their tags inside the envelope lets existing wallet code parse group payments, as [`spec/02.md`](../02.md) §6 recommends for matching semantics.
- **Inside the group, not on relays.** Public zaps (NIP-57) publish sender, recipient, and amount. A group payment should be as private as the group's messages; sealing it in the durable message stream achieves that with no new coordinator surface.
- **Cashu as default.** Tokens are verifiable offline (DLEQ), need no server on the sender's side, and can be locked to one recipient with a refund path. LNURL-withdraw needs a reachable service per sender and cannot be addressed to one member, so it fits open payouts better than tips.
- **Group-scoped payment info.** Using the member's public `kind: 10019` would link their group membership to their public wallet key at the mint. An in-group advertisement keeps that link inside the group.

### 9. Open Questions

- Whether groups want an admin-set list of default or trusted mints, and whether that belongs in `cordn_group_metadata` ([`spec/01.md`](../01.md)) or in an admin-authored application envelope.
- Payment requests in the other direction (asking a member to pay), e.g. [NUT-18](https://github.com/cashubtc/nuts/blob/main/18.md) payment requests or BOLT11/BOLT12 invoices with a LUD-21 verify URL.
- Whether an optional in-group receipt (beyond a `kind: 7` reaction) is useful.
