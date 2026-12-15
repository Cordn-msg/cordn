import type { NostrEvent } from "nostr-tools";
import type { KeyPackage, Welcome } from "ts-mls";
import type { ConsumedJoinRequestRef, ConsumedWelcomeRef } from "@cordn/core";

export type { ConsumedJoinRequestRef, ConsumedWelcomeRef };

/** Listing fields only. `kp_list` never reads the MLS body, so listing must
 *  not pay to decode it. */
export interface PublishedKeyPackageMetadata {
  /** Internal insertion sequence used for opaque, deletion-safe pagination. */
  sequence?: number;
  stablePubkey: string;
  keyPackageRef: string;
  isLastResort: boolean;
  publishedAt: number;
}

export interface PublishedKeyPackageRecord extends PublishedKeyPackageMetadata {
  keyPackage: KeyPackage;
  publicationEvent: NostrEvent;
}

export interface WelcomeQueueRecord {
  /** Internal insertion sequence used for opaque, deletion-safe pagination. */
  sequence?: number;
  targetStablePubkey: string;
  keyPackageReference: string;
  welcome: Welcome;
  createdAt: number;
  joinAfterCursor?: number;
}

/** Like {@link ConsumedJoinRequestRef} but carrying its own `groupId`, for
 *  the multi-group fetch where consumed items may span several groups. */
export interface ConsumedJoinRequestWithGroupRef extends ConsumedJoinRequestRef {
  groupId: string;
}

export interface JoinRequestRecord {
  /** Internal insertion sequence used for opaque, deletion-safe pagination. */
  sequence?: number;
  groupId: string;
  requesterStablePubkey: string;
  keyPackageRef: string;
  createdAt: number;
}

export interface GroupRoutingRecord {
  groupId: string;
  lastMessageCursor: number;
}

export interface GroupMessageRecord {
  cursor: number;
  groupId: string;
  opaqueMessage: Uint8Array;
  createdAt: number;
}

export interface LiveGroupMessageRecord {
  live: true;
  groupId: string;
  opaqueMessage: Uint8Array;
  at: number;
}

export interface PublishKeyPackageInput {
  stablePubkey: string;
  keyPackage: KeyPackage;
  keyPackageRef: string;
  publicationEvent: NostrEvent;
}

export interface StoreWelcomeInput {
  targetStablePubkey: string;
  keyPackageReference: string;
  welcome: Welcome;
  joinAfterCursor?: number;
}

export interface StoreJoinRequestInput {
  groupId: string;
  requesterStablePubkey: string;
  keyPackageRef: string;
}

export interface PostGroupMessageInput {
  opaqueMessage: Uint8Array;
  /** Outer delivery group id. The coordinator routes by this gid directly
   *  and never decodes the MLS payload. */
  groupId: string;
}

export type PostLiveGroupMessageInput = PostGroupMessageInput;

export interface FetchGroupMessagesInput {
  groupId: string;
  afterCursor?: number;
  /** Maximum rows to read. Omit for the legacy unbounded fetch. */
  limit?: number;
}

export interface IterateGroupMessagesInput extends FetchGroupMessagesInput {
  /** Exclusive upper cursor for a bounded catch-up snapshot. */
  beforeCursor?: number;
}

export type SubscribeGroupMessagesInput = FetchGroupMessagesInput;

export interface FetchManyGroupMessagesInput {
  groups: FetchGroupMessagesInput[];
}

export type SubscribeManyGroupMessagesInput = FetchManyGroupMessagesInput & {
  includeLive?: boolean;
};

export interface FetchManyPendingJoinRequestsInput {
  groups: { groupId: string }[];
  consumed?: ConsumedJoinRequestWithGroupRef[];
}
