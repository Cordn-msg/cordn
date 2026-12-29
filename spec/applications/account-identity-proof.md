# Cordn Account Identity Proofs

- Status: Draft

## Abstract

This document defines two complementary mechanisms for binding `cordn` group activity to stable Nostr identities: authentication of application-message senders through the MLS sender leaf rather than sender-supplied claims, and an optional account identity proof carried in MLS `LeafNode` extensions.

The account identity proof is a BIP-340 signature by a Nostr account key over an MLS leaf signature key, produced as a canonical Nostr kind `450` event and transported in binary form inside the leaf's `app_data_dictionary` extension. It lets any group member verify from the ratchet tree alone that the holder of a Nostr account key authorized a specific MLS leaf key. Proofs are advisory for local confirmation status: missing or invalid proofs never block membership changes, message delivery, or messaging. How clients present confirmation status is left to each application.

This document specifies the concrete profile procedures for the sender-leaf authorship binding of [`spec/02.md`](../02.md) §5. BasicCredential conventions build on [`spec/00.md`](../00.md) §6, and delivery/cursor behavior follows [`spec/03.md`](../03.md).

## Specification

### 1. Overview

`cordn` binds Nostr identities to MLS leaves at two distinct layers:

- **MLS leaf sender authentication (§2).** MLS already authenticates which leaf signed an application message through `senderData`. AAD and the message envelope `pubkey` are claims made by that sender and MUST be checked against the sender leaf's credential, never used as the source of authorship.
- **Account identity proofs (§3–§6).** A BasicCredential identity inside a leaf states a claimed Nostr pubkey; an `app_data_dictionary` proof additionally carries a Nostr account signature authorizing that leaf's signature key. Proofs let any client compute a deterministic confirmation status per account from the ratchet tree without trusting coordinator assertions.

Coordinators play no role in either mechanism. Proofs live only inside MLS ratchet tree leaves, never on relays and never in coordinator storage.

### 2. BasicCredential Identity and Sender Leaf Authentication

#### 2.1 Canonical BasicCredential Identity

For the profile in this specification, the canonical encoding of [`spec/00.md`](../00.md) §6 is:

- Credential type: MLS `BasicCredential` (type `1`).
- `identity` bytes: the UTF-8 encoding of the account's 64-character lowercase hexadecimal Nostr public key (x-only, no prefix, no whitespace).

Writers MUST emit this canonical form. When comparing a credential identity to a proof or sender claim, verifiers MUST reject values that do not resolve to a 64-character lowercase hexadecimal string; verifiers MAY trim surrounding whitespace and fold hex case before comparison.

#### 2.2 Authenticating Application Message Senders

This section specifies the concrete profile procedure for the sender-leaf authorship binding required by [`spec/02.md`](../02.md) §5. For every MLS application message carried as a `cordn` sealed group message ([`spec/03.md`](../03.md)), receivers MUST derive the authenticated sender identity from the MLS sender leaf:

1. Obtain the sender leaf index from the MLS `senderData` of the processed application message (`senderLeafIndex` in MLS processing results).
2. Locate that leaf in the ratchet tree of the epoch in which the message was sent: the current ratchet tree when the message belongs to the current epoch, or the retained historical-epoch ratchet tree for the message's epoch.
3. Read the `BasicCredential` identity from that leaf and normalize it per §2.1. The MLS-authenticated sender identity is this leaf-derived identity. AAD and envelope `pubkey` MUST NOT be used to select the leaf or supply the authenticated identity.
4. Require the message AAD sender value (when carried in the existing `cordn` sender-in-AAD convention) and the envelope `pubkey` of [`spec/02.md`](../02.md) to each equal that leaf-derived identity after §2.1 normalization.

If the sender leaf index is missing or invalid, the epoch's ratchet tree is not retained, the leaf credential is not a `BasicCredential`, or any of the identity comparisons fail, the receiver MUST reject the envelope. Rejection MUST be non-fatal to group sync:

- The MLS state transition already performed by message processing (ratchet advancement and epoch progression) MUST be kept.
- The per-group delivery cursor and fetch progression MUST advance past the rejected record so a forged or malformed row cannot be reprocessed forever.
- The receiver MUST NOT deliver the envelope, MUST NOT treat it as authored by the claimed pubkey, and MUST NOT mark the group poisoned or trigger group-recovery loops on this basis alone (a bounded diagnostic/sync issue record MAY be kept).

This non-fatal rejection rule applies to envelope authorship and shape failures, not to MLS cryptographic processing failures. Account identity proofs (§5) are never consulted to accept or reject an application message.

#### 2.3 Credential Continuity

The credential of a leaf does not change while that leaf is in the group ([`spec/00.md`](../00.md) §6). A receiver MUST compare the credential of every replacing leaf with the credential of the leaf it replaces, and MUST refuse the whole Commit if they are not identical (same credential type, same `identity` bytes, without the §2.1 normalization):

- for each Update proposal in the Commit, inline or by reference: the proposal's LeafNode against the proposer's current leaf;
- for the Commit's UpdatePath: its LeafNode against the committer's current leaf.

Both comparisons use the ratchet tree as it was before any proposal in the Commit is applied. A leaf added by an Add proposal replaces nothing and is outside this rule. External Commits are refused outright (§2.4).

On refusal the receiver MUST keep its previous MLS state and epoch, MUST advance its delivery cursor past the record, and SHOULD record a diagnostic. This check does not depend on account identity proofs and applies whether or not either leaf carries one.

A client that refuses such a Commit stays on its epoch, while a client that applies it moves on, so the two part ways in that group. The check is therefore a requirement on every receiver rather than a local choice.

#### 2.4 External Commits

An MLS external Commit (RFC 9420 §12.4.3.2) lets a joiner add its own leaf, naming any account, without an Add from a current member. §2.3 does not catch this, because the new leaf need not replace one. `cordn` members join only through an Add and its Welcome ([`spec/00.md`](../00.md) §6), so:

- A client MUST NOT send external Commits.
- A receiver MUST refuse a Commit whose sender type is not `member`.
- A receiver MUST refuse a Commit from a `member` sender that carries an ExternalInit proposal, inline or by reference.

A Commit is external because of its sender type, never because of what it carries. Receivers MUST check both conditions themselves unless their MLS library does, since a library may classify a Commit by the presence of ExternalInit alone.

Refusal has the same effect as in §2.3: the previous MLS state and epoch are kept, the delivery cursor advances past the record, and a diagnostic SHOULD be recorded. It does not depend on account identity proofs, and it is likewise a requirement on every receiver, because a client that applies such a Commit parts ways with those that refuse it.

### 3. Account Identity Proof Event

#### 3.1 Signed Event

An account identity proof is a Nostr event signed by the account's Nostr key. The full event is only a signing template and verification preimage; it is **never** published to Nostr relays and never stored by coordinators.

```text
pubkey     = the account's public key (64 lowercase hex chars)
created_at = Unix seconds when the proof is requested (integer, 1 .. 2^53 - 1)
kind       = 450
tags       = [
  ["component", "0x8009"],
  ["ciphersuite", "0x0001"],
  ["signature_scheme", "0x0807"],
  ["mls_signature_key", "<the leaf's signature_key, 64 lowercase hex chars, no prefix>"]
]
content    = "Authorize this MLS leaf key for my account"
```

Rules:

- Exactly these four tags MUST be present, once each, in the order shown. There MUST NOT be a `d` tag or any other tag.
- `0x8009` is the account identity proof component identifier defined in §4. `0x0001` is `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` and `0x0807` is its Ed25519 signature scheme; this version of the profile applies to that ciphersuite.
- `mls_signature_key` is the MLS `LeafNode.signaturePublicKey` (32-byte Ed25519 key) of the leaf being authorized, hex-encoded lowercase, not the Nostr pubkey and not a hash of it.
- `content` MUST be the exact ASCII string above, with no trailing newline, punctuation, or variation.
- The event `id` is the NIP-01 event hash and the signature is a BIP-340 Schnorr signature by `pubkey` over `id`.

The proof binds an account public key to one MLS leaf signature key and nothing else. It has no protocol expiry and is valid in any leaf, in any group, that uses that same `signaturePublicKey` and carries the same account identity.

#### 3.2 Signer Result Validation

When a Nostr signer (extension, NIP-46 remote signer, or local key) returns a complete signed event rather than a bare signature, the client MUST verify before caching or embedding the proof that:

- `event.pubkey` equals the requested account public key (lowercase hex)
- `event.created_at` equals the requested `created_at`
- `event.kind` is `450`
- `event.tags` equals the four tags above, in exact order and with exact values, with no extra or missing tags
- `event.content` equals the exact content string above
- `event.id` equals the recomputed NIP-01 hash of those fields
- the BIP-340 signature is valid over `event.id` for `event.pubkey`

If any check fails, the proof MUST be discarded and treated as a signer failure (§6).

### 4. Proof Encoding in the Leaf

The proof is carried in the **LeafNode** as component `0x8009` of an `app_data_dictionary` extension (extension type `0x0006`, MLS extensions draft), not as a custom top-level LeafNode extension and not in the outer KeyPackage `app_data_dictionary`.

The `0x8009` component value is exactly 104 bytes:

```text
struct {
  opaque signer_pubkey[32];   // 32-byte x-only account pubkey (raw bytes of lowercase hex encoding)
  uint64 created_at;          // unsigned 64-bit big-endian
  opaque signature[64];       // BIP-340 signature bytes
} CordnAccountIdentityProof;
```

Leaf extension construction rules for writers:

- Extension type MUST be `0x0006` (`app_data_dictionary`) on the `LeafNode`.
- The dictionary maps component id `0x8009` to the exact 104-byte value. Dictionary entries are encoded as `uint16 component_id` followed by `varBytes value`, sorted by strictly ascending component id with no duplicate ids and no trailing bytes, all inside the outer `varBytes` dictionary payload.
- The same dictionary MUST list `0x8009` under component `0x0001` (`app_components`). The `app_components` value is a `ComponentsList` (`varBytes` of ascending unique `uint16` component ids, itself wrapped in the dictionary's `varBytes`).
- The leaf's `capabilities.extensions` MUST include `0x0006`.
- Adding or replacing the proof MUST preserve unrelated entries in an existing `0x0006` dictionary, unrelated `app_components` entries, and unrelated leaf extensions and capabilities. If an existing `0x0006` dictionary cannot be decoded cleanly, the writer SHOULD build a fresh dictionary containing `0x0001` and `0x8009` rather than failing the commit.
- The KeyPackage outer `0x0006` dictionary (such as the last-resort marker component `0x0004`) is separate and unaffected.

With only `0x8009` present, the 116-byte extension data is:

```text
40 72                       dictionary varBytes length, 114 bytes
  00 01  03 02 80 09        0x0001 app_components: [0x8009]
  80 09  40 68 <104 bytes>  0x8009 the proof
```

### 5. Proof Verification and Confirmation

A leaf is **confirmed** for its claimed account when all three hold:

1. Its `0x0006` `app_data_dictionary` decodes strictly and contains a `0x8009` entry of exactly 104 bytes whose `created_at` is in `1 .. 2^53 - 1`.
2. The proof's `signer_pubkey` equals the account public key named by the leaf's canonical BasicCredential identity (§2.1).
3. Rebuilding the §3.1 event from `signer_pubkey`, `created_at`, and the **leaf's `signaturePublicKey`** (never a key supplied inside the proof) yields a NIP-01 `id` whose BIP-340 signature in the proof verifies.

Additional rules:

- Check leaves from the group's current ratchet tree. A confirmed account in a group is computed from current tree membership, not from messages or historical credentials.
- There is no maximum age on `created_at` beyond the range check above.
- The `0x0001` `app_components` listing is required on writing (§4) but is **not** required when verifying, for interoperability with leaves built by other clients.
- An account is confirmed in a group if and only if it has at least one leaf in the current ratchet tree and **every** current tree leaf whose BasicCredential identity resolves to that account is confirmed. One unproved leaf for the same account removes confirmation for that account.
- **Refuse nothing over a proof.** Missing, malformed, or invalid proofs MUST NOT cause rejection of a KeyPackage, Add, Welcome, Commit, or application message, and MUST NOT affect MLS processing or cursor progression. Sender leaf authentication (§2.2) is independent of proof validity. This rule is about proofs only and does not relax credential continuity (§2.3) or the refusal of external Commits (§2.4).
- Verification results MAY be cached, bounded in size, keyed by `(account pubkey, leaf signaturePublicKey, proof bytes)`. Any per-tree confirmed-set cache MUST be invalidated when the ratchet tree changes.

### 6. Proof Creation and Leaf Upkeep

#### 6.1 Creating Proofs for New Signature Keys

A leaf with a new signature key SHOULD be created with its proof. The client generates the leaf signature keypair, obtains the proof signature over its public key (§3), and embeds the proof in the new leaf's `0x0006` dictionary.

| Operation | Rule |
| --- | --- |
| Minting a KeyPackage | Generate a new signature key, request its proof before minting, and include the proof in the KeyPackage leaf node. |
| Creating a group | Include a proof for the creator's leaf signature key in the creator's initial leaf when available. |
| Own Commit or Update with unchanged signature key | Keep `signaturePublicKey` and copy the previous leaf's extensions (preserving `0x8009`, unrelated `0x0006` components, and unrelated extensions) and capabilities into the new leaf. |

One signature per signature key: once a valid proof is obtained for `(account, signaturePublicKey)`, clients SHOULD cache it and reuse those exact proof bytes for future leaves using that signature key. Cached proofs MUST be re-verified on load before reuse. Clients MUST NOT request a new signature from the account signer on ordinary commit paths when no cached proof exists.

If the signer is unavailable, declines, times out, or fails §3.2 validation:

- Failure to obtain a proof MUST NOT by itself cause an otherwise valid KeyPackage mint, group creation, or commit to fail when a proof is optional. The client MAY proceed without a proof; the resulting unproved leaves are simply unconfirmed (§5).
- A client MAY make the proof mandatory for its own account, and refuse to mint a KeyPackage or create a group when the signer declines. This is a local policy about what the client writes. It does not change §5: a client MUST NOT refuse other members' KeyPackages, Commits or messages because a proof is missing.
- After a signer decline or signing failure, clients SHOULD back off background signing requests (for example, pausing background proof signing for the rest of the session) rather than retrying continuously, and MAY retry on a later session.
- A cached proof signed by the account remains valid and SHOULD be attached when available without requesting a new signature.

#### 6.2 Adding Proofs to Existing Leaves

To add a proof to an existing unproved leaf of the account without changing its signature key:

1. Obtain or reuse a proof for the leaf's current `signaturePublicKey`. The signature MUST be obtained **before** taking the group's state/operation lock.
2. Produce an MLS self-update Commit with an UpdatePath whose new `LeafNode` keeps the same `credential` and `signaturePublicKey` and updates `extensions` and `capabilities` per §4. Because `signaturePublicKey` does not change, a proof over that key remains valid after the Update.

Background self-updates to attach proofs MUST be gentle and non-disruptive:

- Skip groups that are removed, poisoned, behind on sync or not reconciled, or have pending local epoch operations/commits. Re-check inside the group lock immediately before creating the commit, and skip (without dropping the need permanently) if a pending operation appeared.
- Space background self-updates out (jittered delays between groups, one group at a time) and defer them while group traffic or client resources are busy rather than running immediate sweeps across all groups. Piggybacking an already-cached proof onto an ordinary commit SHOULD be preferred over a dedicated self-update.
- Clients MAY attach proofs lazily during background maintenance or when a group becomes active locally; groups are not required to be proved immediately on sync readiness.
- Failures to post an upkeep self-update are non-fatal and are retried on a later upkeep pass, without disturbing group health.

KeyPackage lifetime policy, scheduled KeyPackage expiry renewal, and cross-device private-key sharing are out of scope for this document (multi-device state behavior is defined in [`multi-device.md`](multi-device.md)). Linked devices that share one leaf signature key for an account may all reuse a single proof minted for that signature key.

### 7. Security Considerations

- **Leaf authentication versus claims.** MLS `senderData` plus leaf signatures authenticate which leaf sent an application message. AAD and envelope `pubkey` are under sender control, so trusting either to name the sender is a spoofing vulnerability (§2.2).
- **Credential rewriting on existing leaves.** Deriving sender identity from the sender leaf's BasicCredential string still relies on that string naming the real member. If MLS processing accepts arbitrary credential-identity replacements on an existing leaf, a member can replace their credential string with another account's pubkey and pass §2.2. The leaf's own signature does not prevent this: a LeafNode is signed with the key it carries, so a valid signature says nothing about the account it names. Receivers MUST therefore refuse a Commit that changes an existing leaf's credential (§2.3), and high-value actions (such as admin operations) SHOULD NOT rely solely on a self-asserted credential string. An account identity proof is additional evidence because a swapped credential cannot produce a valid `0x8009` signature from the victim's Nostr key over the attacker's leaf signature key — but because proofs are non-blocking, unconfirmed status alone does not reject that message.
- **Joining under another account's name.** An external Commit is signed with the key in the joiner's own new leaf, so its signature is valid whatever account that leaf names. A receiver that applied one would attribute the joiner's messages to the named account and, if that account is an admin, accept the joiner's admin actions. A missing or invalid proof would be the only visible sign, and proofs refuse nothing (§5). Because group messages are sealed under the current epoch's exporter secret ([`spec/03.md`](../03.md)), the attacker is in practice a current member or someone who holds that secret. Receivers MUST therefore refuse external Commits (§2.4).
- **Non-authorization of `0x8009`.** A valid proof proves only that `signer_pubkey` signed a specific Ed25519 leaf signature key at `created_at`. It does not prove membership of any particular group, nor freshness after key compromise, nor correctness of the BasicCredential string if a client does not check `signer_pubkey` against it. Proof checks MUST compare `signer_pubkey` to the leaf credential identity (§5).
- **Cross-protocol separation.** The four-tag template with `content = "Authorize this MLS leaf key for my account"` and no `d` tag is specific to this `cordn` profile. It intentionally does not reuse any other protocol's `d` tag, so a signature produced for another protocol's domain cannot be substituted here and vice versa. Exact tag order and exact content are therefore consensus-critical for signature verification.
- **Denial of service and privacy.** Bounded verdict caches prevent memory growth from attacker-chosen proofs. ECDSA/BIP-340 verification is local CPU work over small inputs. Background self-updates add epoch churn, which is why §6.2 calls for spacing and prefers piggybacked commits. Proofs themselves are public keys and signatures already visible to group members and do not reveal message contents to coordinators.

### 8. Interoperability Requirements

Implementations of this profile MUST agree on all of the following:

- BasicCredential identity is the UTF-8 lowercase hex Nostr pubkey (§2.1).
- Application-message sender identity is derived from the `senderData` leaf credential in the message epoch's ratchet tree, with AAD and envelope `pubkey` matching and non-fatal cursor-advancing rejection on mismatch (§2.2).
- A leaf's credential never changes while the leaf is in the group: a Commit that replaces a leaf with one naming a different credential, through an Update proposal or its UpdatePath, is refused whole, keeping the previous state and epoch and advancing the cursor (§2.3).
- External Commits are never sent. A Commit whose sender type is not `member`, or one from a `member` sender that carries an ExternalInit proposal, is refused with the same effect on state, epoch and cursor (§2.4).
- Kind `450`, `created_at` integer range `1 .. 2^53 - 1`, exact `content` `"Authorize this MLS leaf key for my account"`, and the exact four tags in order with no `d` tag (§3.1).
- 104-byte big-endian proof layout, `0x8009` inside LeafNode `0x0006` `app_data_dictionary`, `0x8009` listed in `0x0001` `app_components` when writing, and `0x0006` in leaf capabilities (§4).
- Verification against the leaf's `signaturePublicKey`, no age limit, `app_components` not required on verify, all-leaves rule per account, and never refusing MLS objects or messages for unproved leaves (§5).

### 9. Rationale

- **Leaf credential over AAD.** MLS already authenticates the sender leaf and decrypts `senderData`; resolving the leaf credential in the message epoch's tree makes sender attribution independent of two sender-chosen strings agreeing with each other. Advancing ratchet and delivery cursors on rejection keeps one forged row from wedging group sync.
- **Leaf signature key binding, not leaf identity bytes.** Signing over `mls_signature_key` rather than the BasicCredential string means the proof is independent of credential formatting and survives Updates and self-updates that rotate leaf encryption keys while keeping the signature key.
- **Binary leaf payload, never a published event.** Carrying 104 bytes instead of a JSON Nostr event with `id`/`sig` avoids duplicating fields that can be reconstructed deterministically from the leaf and keeps the leaf small.
- **Strict four-tag template, no `d` tag.** Rebuilding the event from fixed values plus `(pubkey, created_at, signature_key)` leaves no ambiguity in tag order or extra fields. Omitting the `d` tag and using Cordn's own content string keeps the proof client-agnostic rather than borrowing another protocol's identifier namespace.
- **Advisory by design.** Treating `0x8009` proof validity as an optional per-account confirmation status and never as a gate on group admission or message delivery avoids splitting mixed-version groups or blocking clients whose signers decline proof requests, while letting each application choose how, or whether, to present that status.
