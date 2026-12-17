# Cordn Braid

- Status: Draft

## Abstract

This document defines a **braid**: one logical chat carried by several independent `cordn` MLS groups — its **strands** — each on its own coordinator. It lets a group remain usable when a coordinator is unavailable without adding any coordinator protocol surface.

A braid is configured in the group metadata document ([`spec/01.md`](../01.md)) of each strand. Every strand remains an ordinary MLS group with its own epoch, membership, administrators and coordinator. A braid has no shared MLS state and no ordering across strands. Members discover the other strands from group state and join them as ordinary members; removing or adding a member in one strand does not propagate itself.

Divergence between strands is an expected state, not a protocol error. Implementations are free to decide when and how to attempt operations across several strands.

Implementing this document is optional. A client that does not implement it takes part in a braid through a single strand, as a member of a plain group; §8 is all such a client needs to read.

## Specification

### 1. Overview

- A **strand** is one ordinary `cordn` MLS group with its own `gid`, MLS state, membership, administrators and one coordinator.
- A **braid** is a logical chat identified by a braid id and carried by one or more strands.
- A **braid configuration** names the braid and its strands. It is a field of a strand's `cordn_group_metadata` and is authenticated by that strand's MLS state.
- A **logical message** is one application message sent to several strands of a braid, carried as one envelope ([`spec/02.md`](../02.md)) per strand. Copies share one envelope `id` where they can, and otherwise name a shared **canonical id** (§5).

The following are out of scope: timeline merging, ordering across strands, unread and read state, notifications, media storage, multi-device synchronization, and coordinator handoff. An implementation is expected to present the strands of a braid as one chat, but this document does not prescribe how.

### 2. Braid Configuration

#### 2.1 Placement in the Group Metadata Document

The braid configuration is the `braid_config` trailing field of `CordnGroupMetadata`, at position 2 of the trailing-field registry ([`spec/01.md`](../01.md) §3.1), directly after `coordinator_routing` (position 1). It is framed as `opaque braid_config<0..2^16-1>` with a `uint16` length prefix. An empty field is the two bytes `0x0000` and means no braid is configured.

An encoder that implements this document MUST always write the field, empty when no braid is configured, and MUST write an empty `coordinator_routing` before it when the group has no routing state ([`spec/01.md`](../01.md) §3.1). A decoder that finds the payload ending before this field treats it as empty. A decoder that does not recognize the field ignores it per the trailing-field rule ([`spec/01.md`](../01.md) §4). Appendix A gives test vectors.

The existing `cordn_group_metadata` extension type, capability rules and update rules apply unchanged. A group with an empty braid field is a plain group and behaves exactly as one without the field.

#### 2.2 TLS Serialization

Using TLS presentation language with the `uint16` length framing of [`spec/01.md`](../01.md) §3: each `<0..2^16-1>` value, and each vector of them, has a two-byte big-endian length prefix.

```tls
opaque Pubkey[32];
opaque Gid<0..2^16-1>;
opaque RelayUrl<0..2^16-1>;
opaque BraidId<0..2^16-1>;

enum {
    reserved(0),
    active(1),
    retired(2),
} StrandState;

struct {
    Gid gid;
    Pubkey coordinator;
    RelayUrl relay_urls<0..2^16-1>;
    StrandState state;
} BraidStrand;

struct {
    uint16 version;
    BraidId braid_id;
    BraidStrand strands<0..2^16-1>;
} CordnBraidConfig;
```

- `coordinator` is the coordinator public key as 32 raw bytes, lowercase hex in textual and API representations.
- `relay_urls` lists relays where that coordinator is reachable and MUST contain valid UTF-8 URLs.
- `relay_urls` is one `uint16` length prefix over the concatenated, individually length-prefixed URLs, as in `coordinator_routing`.
- `strands` is one `uint16` length prefix over the concatenated `BraidStrand` entries. Each entry carries its own variable-length fields, so entries are self-delimiting in order.
- `state` is one byte.
- A `retired` strand is never contacted, so its locator is meaningless. Encoders SHOULD write a zeroed `coordinator` and an empty `relay_urls` for retired entries; decoders MUST accept them and MUST NOT rely on a retired entry's locator.

#### 2.3 Versioning

- Version `1` is the initial format defined by this document.
- Version `0` is reserved and MUST NOT be produced.
- Future versions preserve append-only evolution at the end of the structure, following [`spec/01.md`](../01.md) §4.

#### 2.4 Field Semantics and Authority

- `braid_id` is an opaque, non-empty identifier chosen once when the braid is created. It MUST NOT be derived from a strand `gid`, a coordinator public key, or other routing data. Implementations SHOULD randomly generate at least 128 bits of it. Identifiers are compared as byte strings.
- The first non-empty `braid_id` a strand's group state carries is final for that strand. A later configuration update MUST keep it, with one exception: it MAY be replaced by a byte-wise lower id under the merge rule of §3.1. A member who holds a strand's earlier state ignores a configuration in that strand whose `braid_id` changed in any other way, and keeps the last configuration it accepted. This is the only thing that makes the id stable.
- An update that replaces a non-empty configuration with an empty one does not dissolve the braid. A member who held a configuration in that strand keeps the last one it accepted. Such an update is what a client that does not preserve trailing fields ([`spec/01.md`](../01.md) §3.1) produces when it edits other metadata. An administrator's client that implements this document SHOULD write the configuration back when it sees this.
- Each `BraidStrand` names one strand: its delivery group identifier `gid` (opaque, per [`spec/03.md`](../03.md) §2), the coordinator that serves it, the coordinator's relay hints, and its state.
- `active` strands are part of the chat and accept traffic.
- `retired` strands remain part of the braid's history but receive nothing new (§6). Their entries carry only a meaningful `gid` and `state`.
- Every strand of a braid carries a copy of the configuration. A strand's copy is trusted for **its own entry** (the entry whose `gid` equals the strand's gid): its coordinator, relays and state. Entries naming other strands are discovery hints, with one exception: retirement. A `retired` state is honoured from any copy (§6).
- When a strand's metadata also carries `coordinator_routing` ([`coordinator-handoff.md`](coordinator-handoff.md) §4), its `active` locator, and not the strand's own braid entry, says where that strand is reached. The braid entry still serves discovery for readers of other strands. A handoff commit SHOULD rewrite the strand's own braid entry to the new `active` locator in the same commit. Other strands' entries for it are updated when their administrators next write their configuration.
- Only entities permitted to update that strand's group metadata may write the configuration in its metadata. This document defines no additional authorization rule and no cross-strand authority: being an administrator of one strand grants nothing in another, except that a retirement it records is honoured (§6).
- A configuration update replaces the whole `CordnGroupMetadata` document as [`spec/01.md`](../01.md) §8 requires.

#### 2.5 Decoding Tolerance

Decoding a braid configuration MUST NOT throw into message or group ingestion.

- Unknown trailing bytes and unknown fields after version `1` are ignored.
- A version this build does not read, including version `0`, or a configuration with no usable strand is ignored: the group is treated as a plain group.
- A strand entry is dropped when its `gid` is empty, its coordinator is not 32 bytes on an `active` entry, it repeats a `gid` already listed, or its `state` is reserved or unknown.
- A relay URL that is not a valid URL is dropped; the strand entry remains. For a `retired` entry, `coordinator` and `relay_urls` are ignored.

### 3. Identity and Discovery

- A planner or creator chooses `braid_id` and the strand list when creating the braid. A plain group becomes a braid the first time its metadata carries a configuration.
- A newcomer learns the braid from the group metadata document carried in the MLS GroupContext of the Welcome that admits them, before contacting any coordinator. No invitation, declaration message or coordinator query is needed.
- Any member of a strand can read the configuration and thereby discover the other strands of the braid.
- Two groups that carry the same `braid_id` are strands of the same braid even when their strand lists differ (§7).

#### 3.1 Conflicting Braid Ids

Two administrators can braid the same groups at about the same time, each with a new random id. This leaves strands that name each other under different ids.

- Two braid ids `X` and `Y` are **merged** when a strand carrying `X` has an entry with the `gid` of a strand carrying `Y`, and that strand has an entry with the `gid` of the first. Each strand's own state must vouch for the other.
- In a merged pair, the byte-wise lower id wins. Members treat every strand of both as one braid under the lower id, and the strand lists are united as in §7.
- An administrator of a strand that carries the higher id SHOULD rewrite its `braid_id` to the lower id, together with the united strand list. This is the one change §2.4 permits.
- A one-sided reference merges nothing. If a strand lists another strand that carries a different id and does not list it back, that is a stale or hostile hint. Members MUST NOT start sending to the named strand because of it.

Other resolutions are possible. A client could group one-sided references for display only, or refuse to merge at all and leave administrators to rewrite. This document chooses mutual reference because it needs no extra state and does not let one strand pull another into its braid.

- The strand list grows with strand creation and retirement, which are administrator actions. Implementations MAY bound what they retain or display; entries are small, and retired entries carry no locator.

### 4. Joining a Strand

Joining a strand is an ordinary join of that MLS group and reuses the existing primitives only:

1. Publish a KeyPackage on the strand's coordinator ([`spec/00.md`](../00.md) §11).
2. Submit a join request to that coordinator ([`join-requests.md`](join-requests.md)) or receive an invitation from an administrator of that strand.
3. An administrator of that strand admits the member with an ordinary MLS Commit.

There is no new coordinator method, no new group message and no cross-strand approval. Any member of any strand MAY join any active strand at any time. For a new member to be admitted, some administrator of the target strand must act on that strand; membership of another strand does not admit anybody.

An implementation SHOULD make a member's other strands discoverable and MAY offer to join them, but neither the timing of that attempt nor its retry policy is normative.

### 5. Sending to a Braid

- When the copies of a logical message can be identical, the message MUST use the **same envelope** ([`spec/02.md`](../02.md)) in every copy: identical content, kind, `created_at` and tags, and therefore the same envelope `id` derived per [`spec/02.md`](../02.md) §4. Copies differ only in the MLS sealing that protects them per strand ([`spec/03.md`](../03.md) §4).
- Some copies cannot be identical because part of the envelope depends on the strand. The main case is encrypted media ([`encrypted-media.md`](encrypted-media.md)): the key is derived per (group, epoch), so the blob and its `imeta` tag differ per strand. The sender seals one copy first; its envelope `id` is the logical message's **canonical id**. Every other copy MUST carry the tag `["canonical", <canonical id>]` (lowercase hex, [`spec/02.md`](../02.md) §4). A copy without the tag is its own canonical id.
- References to a logical message, such as replies, reactions, edits, deletions and pins, MUST name its canonical id. A receiver resolves a `canonical` tag before matching references, and treats every copy that has the same canonical id as one message.
- Receivers deduplicate copies by canonical id: two envelopes are copies of one logical message when they share an `id` or name the same canonical id. Which copy is shown is a local matter.
- Copies of one logical message have the same author. A receiver MUST ignore a `canonical` tag that names an envelope it holds from a different author, and MUST NOT treat envelopes from different authors as copies of one message.
- A receiver SHOULD also resolve a reference that names the `id` of a copy carrying a `canonical` tag, treating it as naming that copy's canonical id. A client that does not implement this document writes such references (§8).
- The copy that defined the canonical id need not reach every strand. A strand may hold only copies that point to a canonical id it never saw, and references still resolve by that id.
- An implementation MUST NOT send new traffic to a `retired` strand.
- Which strands a sender targets, how copies are queued, when a copy is considered settled, and whether failed copies are retried are implementation concerns. This document imposes no requirement on them.

### 6. Retiring a Strand

- A strand's state changes from `active` to `retired` by writing that state into the configuration of the strand(s) the writing party holds. Retirement is recorded in the configuration of at least the strand being retired when that strand is reachable.
- Before retiring a strand it can reach, a client SHOULD send into that strand an ordinary chat message saying, in words a person can read, that the chat continues on its other coordinators. It is for members whose client does not read the configuration (§8).
- A strand is usually retired because its coordinator is gone, so its own configuration often cannot record the change. Retirement is therefore the exception to the own-entry authority of §2.4: a member treats a strand as `retired` when **any** configuration they hold, in any strand of the braid, marks it `retired`. That includes configurations they held in the past.
- Retirement is permanent: once a member has seen a strand marked `retired`, a later configuration that omits it or marks it `active` does not make it active again. A coordinator brought back into use is a new strand with a new `gid`.
- A configuration that names no `active` strand MUST be ignored, so the last active strand cannot be retired. A member also ignores a retirement that would leave no strand active in their own view of the braid. They keep the strands whose own configuration says `active` until another strand is active for them.
- A retired strand's group state and history remain readable by members who hold them. What is kept, shown or offered is a local matter.
- Retiring a strand is advisory to other members: a member who never reads the update keeps an active copy until they do.

### 7. Consistency Expectations

The following are properties of the model, not conformance requirements on timing or policy.

- Strands of one braid are independent MLS groups. They have different epochs, member sets, administrator lists, metadata and histories, and they are not kept equal by any protocol mechanism.
- A configuration may differ between strands. A member's view of the strand list is the union of what they can read; stale or incomplete copies are expected.
- Applying an operation (add, remove, metadata change, retire) to several strands consists of independent per-strand MLS Commits. Some may succeed and others may fail or not be attempted. A partially applied operation leaves a valid, divergent braid.
- Implementations MAY attempt to keep strands consistent — by mirroring an action to other strands, by retaining failed work for later, or by any other means — and MAY leave them divergent. This document requires neither.
- Implementations MUST NOT reject a strand, block receiving, or fail the braid because strands disagree in configuration, membership, administrators, metadata or epoch.
- A client MAY **withhold** traffic from a strand on membership grounds. For example, it may stop sending to a strand that still contains a member who has been removed from another strand of the braid, until the removal reaches it. Withholding is a sending decision. It MUST NOT invalidate the braid, retire the strand, or stop the client from receiving on it.
- Removing a member from one strand does not remove them from others. Access to a braid's messages is the union of access to its strands.

### 8. Clients That Do Not Implement Braids

Implementing this document is optional. A client that does not implement it treats every strand it belongs to as a plain group and takes part in a braid through a single strand. This section is all such a client needs to read.

#### 8.1 Required

- The client MUST preserve the trailing fields it does not implement when it updates group metadata ([`spec/01.md`](../01.md) §3.1). A metadata update replaces the whole document, so a client that drops them erases the braid configuration from that strand.

Nothing else in this document binds it.

#### 8.2 What to Expect

- Each strand is an ordinary group. A client invited into several strands of one braid sees several groups with the same name and largely the same messages. It MAY take one invitation and leave the others.
- A single strand is not guaranteed to carry every message of the braid. A copy may never be sent to a strand that was unreachable or withheld from when the message was sent (§5, §7), and this document defines no synchronization between strands. A member who wants the whole chat joins its other strands.
- A message whose copies cannot be identical, such as encrypted media, has a different envelope `id` in each strand, and all copies but one carry a `["canonical", <id>]` tag (§5). Replies, reactions, edits, deletions and pins name the canonical id. A client that ignores the tag resolves a reference whenever its strand holds the target under that id, which is every message whose copies are identical, and otherwise shows a missing reference, never a wrong one. Reading the tag on the envelopes of its own strand (§8.3) resolves the rest and needs nothing else from this document. A reference to a message that never reached the strand stays missing either way.
- A strand can be retired (§6). Implementations stop sending to it, and a client that does not read the configuration is not told by the protocol. It may receive the readable notice of §6 as an ordinary message.
- Removing a member is an ordinary commit in one strand and removes them from that strand only (§7). They remain in every other strand they belong to.

#### 8.3 Optional: Following One Strand Knowingly

A client MAY decode the configuration (§2.2, §2.5) without implementing the rest of this document. Such a client:

- SHOULD show the strands of one braid it belongs to, recognized by their `braid_id`, as one chat, and follow one of them;
- SHOULD, when the strand it follows is retired (§6), join another active strand (§4) or tell the user that the chat continues elsewhere;
- SHOULD resolve `canonical` tags: treat an envelope that carries one as having that id when matching references, and name the canonical id in its own references (§5);
- MUST NOT send new traffic to a strand it knows to be retired.

It does not create or change a configuration. It only preserves it (§8.1).

#### 8.4 What Implementations Owe a Single-Strand Member

- Membership of a single strand is a valid way to take part in a braid. Implementations MUST NOT treat a member's absence from other strands as an error, and MUST NOT remove such a member, withhold traffic on that ground, or degrade the braid because of it.
- An implementation SHOULD NOT repeat an invitation into another strand that the member has not taken.
- Absence is not removal. What a client does about a removal recorded in a strand (mirror it to other strands, withhold, or nothing) is its own choice (§7).
- An emptied configuration does not dissolve a braid (§2.4), a reference that names a copy's own id is resolved (§5), and a strand is retired with a readable notice (§6).
- Removing a member from the chat, and whether the chat uses several coordinators at all, are the responsibility of its administrators. This document does not arbitrate between administrators who disagree.

### 9. Interoperability Requirements

Implementations MUST agree on all of the following:

- the `braid_config` trailing field's placement, serialization and versioning (§2.1–§2.3);
- `braid_id` as an opaque, stable, non-derived identifier, and `gid` as opaque (§2.4, §3);
- the authority rule: a strand's copy of the configuration is authoritative for that strand's own entry and is protected by that strand's metadata authorization (§2.4);
- the position and framing of `braid_config` in the trailing-field registry (§2.1, [`spec/01.md`](../01.md) §3.1), checked against Appendix A;
- `braid_id` finality and the merge rule for conflicting ids (§2.4, §3.1);
- the precedence of `coordinator_routing.active` over a strand's own entry (§2.4);
- tolerant decoding of the configuration (§2.5);
- the shared envelope identity of a logical message across strands, the `canonical` tag, and references by canonical id (§5);
- retirement from any held configuration, its permanence, and the last-active-strand rule (§6);
- reuse of existing join primitives for joining a strand (§4);
- preservation of unknown trailing fields when updating group metadata ([`spec/01.md`](../01.md) §3.1);
- an emptied configuration not dissolving a braid (§2.4);
- single-strand membership as a valid way to take part in a braid (§8.4).

Everything else in this document is informative or descriptive.

### 10. Security Considerations

- Membership divergence is a security property, not only a UX state: a member removed from one strand still holds that strand's keys and remains able to read anything sent to the other strands where they are still a member. Administrators who need a member gone from the chat must remove them from every strand that carries it. Until that happens, withholding traffic from the strands the removal has not reached (§7) is the only thing that stops the removed member reading on. Clients SHOULD offer it.
- Because retirement is honoured from any strand's copy (§6), an administrator of one strand can make members stop sending to another strand. This is no more than they could do by withholding, and the last-active-strand rule keeps it from silencing the braid.
- In a group with no administrators (egalitarian mode, [`spec/01.md`](../01.md) §5.3), any member can update the configuration. They can add a strand on a coordinator they control, and members who follow it send their messages there. This is the same power as adding a member to the group, but clients SHOULD make a newly added strand visible to members.
- There is no cross-strand authority over membership or metadata. An administrator of one strand cannot force changes into another strand's membership or metadata; they can only attempt ordinary operations where they have that strand's authority. Retirement is the only state one strand's configuration can set for another (§6).
- A configuration is only as authentic as the strand whose MLS state carries it. An entry naming another strand is a hint; a malicious or stale hint can misdirect discovery but cannot grant membership or decrypt content. Clients SHOULD treat a mismatch between a hint and the target strand's own metadata as expected and fail over to the target's own entry.
- Because the braid id travels inside MLS-protected metadata, it is not visible to coordinators.

### 11. Rationale

- **Metadata, not a control group.** `cordn_group_metadata` is already an authenticated, extensible, append-only part of the MLS GroupContext and is delivered in the Welcome. Carrying the strand list there avoids a second MLS group to administer, a declaration message kind, and any application-message merging rules.
- **No shared MLS state.** Independent strands keep each coordinator's ordering local, require no leader or failover commit to keep messaging available, and preserve the single-writer discipline within each ordinary group. Coordinator handoff remains applicable to each strand independently.
- **Soft consistency.** Any stronger guarantee across strands would need either a shared MLS group (defeating independence) or a client-side state-resolution protocol (seen elsewhere to produce timestamp races and repair churn). Leaving consistency to administrators and implementations keeps the wire contract small.
- **Self-service membership.** Reusing KeyPackages and join requests means a member can always join every strand that names them without an administrator holding a key package on every coordinator, and without a new protocol for "joining a braid".
- **Bounded retired footprint.** Retired strands need only a `gid` and a state, not a coordinator locator, so a long-lived braid that churns coordinators does not carry routing data for strands it has left behind.
- **Opaque identifiers.** Deriving a strand `gid` from the braid id and coordinator makes strands predictable to third parties, and breaks when a coordinator changes. Opaque gids and a random braid id keep identifiers unguessable and independent of routing.

### 12. Worked Example

Alice administers group `g1` on coordinator A, with Bob as a member and metadata in `g1`.

1. Alice adds coordinator B. Her client creates a new group `g2` on B, copying the name, picture and administrator list, and commits a braid configuration naming `g1` (active, coordinator A) and `g2` (active, coordinator B) into the metadata of `g1` and `g2`. Both groups carry the same braid id.
2. Alice and Bob send a message: each produces two envelopes with identical content and `id`, sealed separately for `g1` and `g2`.
3. Carol joins through a join request on `g1`. The Welcome's GroupContext metadata names `g2` and coordinator B. Carol's client publishes a KeyPackage on B and submits a join request for `g2`; Alice (an administrator of both strands) admits her there.
4. Coordinator B becomes unreachable. Alice and Bob continue on `g1`; messages sent then are not present in `g2` unless re-sent or retried there. Carol remains a member of both.
5. Alice removes Bob from `g1`. Her client may also remove him from `g2`; if B is down, that does not happen. Bob remains able to read `g2` until removed there. The braid stays valid.
6. Alice retires `g2` by marking it `retired` in `g1`'s configuration; when `g2` is reachable the same state is written there. Members who read the update stop sending to `g2` and keep its history; the braid continues on `g1`.

## Appendix A. Test Vectors

All values are hex. `CordnGroupMetadata` vectors use the name `braid` (`6272616964`) and leave `description`, `admin_pubkeys`, `icon` and `image_url` empty. Both carry an empty `coordinator_routing` (position 1) before `braid_config` (position 2). A decoder that knows only `coordinator_routing` decodes both as a plain group named `braid` with no routing state.

### A.1 Plain group, no braid

```
0001                version 1
0005 6272616964     name "braid"
0000                description
0000                admin_pubkeys
0000                icon
0000                image_url
0000                coordinator_routing (empty)
0000                braid_config (empty)
```

```
000100056272616964000000000000000000000000
```

### A.2 Two-strand configuration

`braid_id` is `000102030405060708090a0b0c0d0e0f`. Strand 1 is `active`: gid sixteen `11` bytes, coordinator thirty-two `aa` bytes, one relay `wss://relay.example.com`. Strand 2 is `retired`: gid sixteen `22` bytes, zeroed coordinator, no relays.

`CordnBraidConfig` payload (153 bytes):

```
0001                                  version 1
0010 000102030405060708090a0b0c0d0e0f braid_id
0083                                  strands, 131 bytes
  0010 11111111111111111111111111111111                                   gid
  aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa       coordinator
  0019 0017 7773733a2f2f72656c61792e6578616d706c652e636f6d               relay_urls
  01                                                                     active
  0010 22222222222222222222222222222222                                   gid
  0000000000000000000000000000000000000000000000000000000000000000       coordinator (zeroed)
  0000                                                                   relay_urls (empty)
  02                                                                     retired
```

```
00010010000102030405060708090a0b0c0d0e0f0083001011111111111111111111111111111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa001900177773733a2f2f72656c61792e6578616d706c652e636f6d010010222222222222222222222222222222220000000000000000000000000000000000000000000000000000000000000000000002
```

The full metadata document is A.1 with its final `0000` replaced by `0099` and the payload above:

```
00010005627261696400000000000000000000009900010010000102030405060708090a0b0c0d0e0f0083001011111111111111111111111111111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa001900177773733a2f2f72656c61792e6578616d706c652e636f6d010010222222222222222222222222222222220000000000000000000000000000000000000000000000000000000000000000000002
```
