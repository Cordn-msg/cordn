# Cordn Braid

- Status: Draft

## Abstract

This document defines a **braid**: one logical chat carried by several independent `cordn` MLS groups — its **strands** — each on its own coordinator. It lets a group remain usable when a coordinator is unavailable without adding any coordinator protocol surface.

A braid is configured in the group metadata document ([`spec/01.md`](../01.md)) of each strand. Every strand remains an ordinary MLS group with its own epoch, membership, administrators and coordinator. A braid has no shared MLS state and no ordering across strands. Members discover the other strands from group state and join them as ordinary members; removing or adding a member in one strand does not propagate itself.

Divergence between strands is an expected state, not a protocol error. Implementations are free to decide when and how to attempt operations across several strands.

## Specification

### 1. Overview

- A **strand** is one ordinary `cordn` MLS group with its own `gid`, MLS state, membership, administrators and one coordinator.
- A **braid** is a logical chat identified by a braid id and carried by one or more strands.
- A **braid configuration** names the braid and its strands. It is a field of a strand's `cordn_group_metadata` and is authenticated by that strand's MLS state.
- A **logical message** is one application message sent to several strands of a braid, carried as one envelope ([`spec/02.md`](../02.md)) per strand with the same envelope `id`.

The following are out of scope: timeline merging, ordering across strands, unread and read state, notifications, media storage, multi-device synchronization, and coordinator handoff. An implementation is expected to present the strands of a braid as one chat, but this document does not prescribe how.

### 2. Braid Configuration

#### 2.1 Placement in the Group Metadata Document

The braid configuration is an optional trailing field of `CordnGroupMetadata` ([`spec/01.md`](../01.md) §3), appended after any previously defined trailing field. Encoders MUST always write the field (empty when no braid is configured) so that later fields keep their position. Decoders that do not recognize it MUST ignore it per the trailing-field rule ([`spec/01.md`](../01.md) §4).

The existing `cordn_group_metadata` extension type, capability rules and update rules apply unchanged. A group with an empty braid field is a plain group and behaves exactly as one without the field.

#### 2.2 TLS Serialization

Using TLS presentation language with MLS variable-length vector encoding conventions, following [`spec/01.md`](../01.md) §3:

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
- `strands` is encoded as concatenated `BraidStrand` entries. Each entry carries its own variable-length fields, so entries are self-delimiting in order.
- A `retired` strand is never contacted, so its locator is meaningless. Encoders SHOULD write a zeroed `coordinator` and an empty `relay_urls` for retired entries; decoders MUST accept them and MUST NOT rely on a retired entry's locator.

#### 2.3 Versioning

- Version `1` is the initial format defined by this document.
- Version `0` is reserved and MUST NOT be produced.
- Future versions preserve append-only evolution at the end of the structure, following [`spec/01.md`](../01.md) §4.

#### 2.4 Field Semantics and Authority

- `braid_id` is an opaque, non-empty identifier chosen once when the braid is created. It is stable for the life of the braid and MUST NOT be derived from a strand `gid`, a coordinator public key, or other routing data. Implementations SHOULD randomly generate at least 128 bits of it.
- Each `BraidStrand` names one strand: its delivery group identifier `gid` (opaque, per [`spec/03.md`](../03.md) §2), the coordinator that serves it, the coordinator's relay hints, and its state.
- `active` strands are part of the chat and accept traffic.
- `retired` strands remain part of the braid's history but receive nothing new (§6). Their entries carry only a meaningful `gid` and `state`.
- Every strand of a braid carries a copy of the configuration. A strand's copy is trusted for **its own entry** (the entry whose `gid` equals the strand's gid): its coordinator, relays and state. Entries naming other strands are discovery hints.
- Only entities permitted to update that strand's group metadata may write the configuration in its metadata. This document defines no additional authorization rule and no cross-strand authority: being an administrator of one strand grants nothing in another.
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
- The strand list grows with strand creation and retirement, which are administrator actions. Implementations MAY bound what they retain or display; entries are small, and retired entries carry no locator.

### 4. Joining a Strand

Joining a strand is an ordinary join of that MLS group and reuses the existing primitives only:

1. Publish a KeyPackage on the strand's coordinator ([`spec/00.md`](../00.md) §11).
2. Submit a join request to that coordinator ([`join-requests.md`](join-requests.md)) or receive an invitation from an administrator of that strand.
3. An administrator of that strand admits the member with an ordinary MLS Commit.

There is no new coordinator method, no new group message and no cross-strand approval. Any member of any strand MAY join any active strand at any time. For a new member to be admitted, some administrator of the target strand must act on that strand; membership of another strand does not admit anybody.

An implementation SHOULD make a member's other strands discoverable and MAY offer to join them, but neither the timing of that attempt nor its retry policy is normative.

### 5. Sending to a Braid

- A logical message sent to several strands MUST use the **same envelope** ([`spec/02.md`](../02.md)) in every copy: identical content, kind, `created_at` and tags, and therefore the same envelope `id` derived per [`spec/02.md`](../02.md) §4. Copies differ only in the MLS sealing that protects them per strand ([`spec/03.md`](../03.md) §4).
- Because the envelope `id` is shared, receivers deduplicate copies by `id` per the existing envelope rules.
- An implementation MUST NOT send new traffic to a `retired` strand.
- Which strands a sender targets, how copies are queued, when a copy is considered settled, and whether failed copies are retried are implementation concerns. This document imposes no requirement on them.

### 6. Retiring a Strand

- A strand's state changes from `active` to `retired` by writing that state into the configuration of the strand(s) the writing party holds. Retirement is recorded in the configuration of at least the strand being retired when that strand is reachable.
- Retirement is permanent: once a configuration marks a strand `retired`, a later configuration that omits it does not make it active again. A coordinator brought back into use is a new strand.
- A configuration that names no `active` strand MUST be ignored; the last active strand cannot be retired.
- A retired strand's group state and history remain readable by members who hold them. What is kept, shown or offered is a local matter.
- Retiring a strand is advisory to other members: a member who never reads the update keeps an active copy until they do.

### 7. Consistency Expectations

The following are properties of the model, not conformance requirements on timing or policy.

- Strands of one braid are independent MLS groups. They have different epochs, member sets, administrator lists, metadata and histories, and they are not kept equal by any protocol mechanism.
- A configuration may differ between strands. A member's view of the strand list is the union of what they can read; stale or incomplete copies are expected.
- Applying an operation (add, remove, metadata change, retire) to several strands consists of independent per-strand MLS Commits. Some may succeed and others may fail or not be attempted. A partially applied operation leaves a valid, divergent braid.
- Implementations MAY attempt to keep strands consistent — by mirroring an action to other strands, by retaining failed work for later, or by any other means — and MAY leave them divergent. This document requires neither.
- Implementations MUST NOT reject a strand, block sending or receiving, or fail the braid because strands disagree in configuration, membership, administrators, metadata or epoch.
- Removing a member from one strand does not remove them from others. Access to a braid's messages is the union of access to its strands.

### 8. Interoperability Requirements

Implementations MUST agree on all of the following:

- the `braid_config` trailing field's placement, serialization and versioning (§2.1–§2.3);
- `braid_id` as an opaque, stable, non-derived identifier, and `gid` as opaque (§2.4, §3);
- the authority rule: a strand's copy of the configuration is authoritative for that strand's own entry and is protected by that strand's metadata authorization (§2.4);
- tolerant decoding of the configuration (§2.5);
- the shared envelope identity of a logical message across strands (§5);
- retirement permanence and the last-active-strand rule (§6);
- reuse of existing join primitives for joining a strand (§4).

Everything else in this document is informative or descriptive.

### 9. Security Considerations

- Membership divergence is a security property, not only a UX state: a member removed from one strand still holds that strand's keys and remains able to read anything sent to the other strands where they are still a member. Administrators who need a member gone from the chat must remove them from every strand that carries it.
- There is no cross-strand authority. An administrator of one strand cannot force changes into another strand's membership or metadata; they can only attempt ordinary operations where they have that strand's authority.
- A configuration is only as authentic as the strand whose MLS state carries it. An entry naming another strand is a hint; a malicious or stale hint can misdirect discovery but cannot grant membership or decrypt content. Clients SHOULD treat a mismatch between a hint and the target strand's own metadata as expected and fail over to the target's own entry.
- Because the braid id travels inside MLS-protected metadata, it is not visible to coordinators.

### 10. Rationale

- **Metadata, not a control group.** `cordn_group_metadata` is already an authenticated, extensible, append-only part of the MLS GroupContext and is delivered in the Welcome. Carrying the strand list there avoids a second MLS group to administer, a declaration message kind, and any application-message merging rules.
- **No shared MLS state.** Independent strands keep each coordinator's ordering local, require no leader or failover commit to keep messaging available, and preserve the single-writer discipline within each ordinary group. Coordinator handoff remains applicable to each strand independently.
- **Soft consistency.** Any stronger guarantee across strands would need either a shared MLS group (defeating independence) or a client-side state-resolution protocol (seen elsewhere to produce timestamp races and repair churn). Leaving consistency to administrators and implementations keeps the wire contract small.
- **Self-service membership.** Reusing KeyPackages and join requests means a member can always join every strand that names them without an administrator holding a key package on every coordinator, and without a new protocol for "joining a braid".
- **Bounded retired footprint.** Retired strands need only a `gid` and a state, not a coordinator locator, so a long-lived braid that churns coordinators does not carry routing data for strands it has left behind.
- **Opaque identifiers.** Deriving a strand `gid` from the braid id and coordinator makes strands predictable to third parties, and breaks when a coordinator changes. Opaque gids and a random braid id keep identifiers unguessable and independent of routing.

### 11. Worked Example

Alice administers group `g1` on coordinator A, with Bob as a member and metadata in `g1`.

1. Alice adds coordinator B. Her client creates a new group `g2` on B, copying the name, picture and administrator list, and commits a braid configuration naming `g1` (active, coordinator A) and `g2` (active, coordinator B) into the metadata of `g1` and `g2`. Both groups carry the same braid id.
2. Alice and Bob send a message: each produces two envelopes with identical content and `id`, sealed separately for `g1` and `g2`.
3. Carol joins through a join request on `g1`. The Welcome's GroupContext metadata names `g2` and coordinator B. Carol's client publishes a KeyPackage on B and submits a join request for `g2`; Alice (an administrator of both strands) admits her there.
4. Coordinator B becomes unreachable. Alice and Bob continue on `g1`; messages sent then are not present in `g2` unless re-sent or retried there. Carol remains a member of both.
5. Alice removes Bob from `g1`. Her client may also remove him from `g2`; if B is down, that does not happen. Bob remains able to read `g2` until removed there. The braid stays valid.
6. Alice retires `g2` by marking it `retired` in `g1`'s configuration; when `g2` is reachable the same state is written there. Members who read the update stop sending to `g2` and keep its history; the braid continues on `g1`.
