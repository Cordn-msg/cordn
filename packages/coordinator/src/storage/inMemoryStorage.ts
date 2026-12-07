import type {
  ConsumedJoinRequestRef,
  ConsumedWelcomeRef,
  FetchManyGroupMessagesInput,
  FetchManyPendingJoinRequestsInput,
  FetchGroupMessagesInput,
  GroupMessageRecord,
  GroupRoutingRecord,
  JoinRequestRecord,
  IterateGroupMessagesInput,
  PublishedKeyPackageMetadata,
  PublishedKeyPackageRecord,
  WelcomeQueueRecord,
} from "../types.ts";

import {
  type AppendGroupMessageParams,
  type CoordinatorStorage,
  MAX_PENDING_JOIN_REQUESTS_PER_GROUP,
  partitionConsumedJoinRequests,
} from "./storage.ts";

interface GroupLog {
  nextCursor: number;
  routing: GroupRoutingRecord;
  messages: GroupMessageRecord[];
}

function createGroupLog(groupId: string): GroupLog {
  return {
    nextCursor: 1,
    routing: {
      groupId,
      lastMessageCursor: 0,
    },
    messages: [],
  };
}

export class InMemoryCoordinatorStorage implements CoordinatorStorage {
  private nextSequence = 1;
  private readonly keyPackagesByIdentity = new Map<
    string,
    PublishedKeyPackageRecord[]
  >();
  private readonly welcomesByIdentity = new Map<string, WelcomeQueueRecord[]>();
  private readonly joinRequestsByGroup = new Map<string, JoinRequestRecord[]>();
  private readonly groups = new Map<string, GroupLog>();

  publishKeyPackage(
    record: PublishedKeyPackageRecord,
  ): PublishedKeyPackageRecord {
    const stored = { ...record, sequence: this.nextSequence++ };
    const records = this.keyPackagesByIdentity.get(record.stablePubkey) ?? [];
    records.push(stored);
    this.keyPackagesByIdentity.set(record.stablePubkey, records);

    return stored;
  }

  listKeyPackagesForIdentity(
    stablePubkey: string,
  ): PublishedKeyPackageRecord[] {
    return this.keyPackagesByIdentity.get(stablePubkey) ?? [];
  }

  listAllKeyPackages(
    stablePubkeys?: readonly string[],
  ): PublishedKeyPackageMetadata[] {
    return [...this.iterateAllKeyPackages(undefined, undefined, stablePubkeys)];
  }

  *iterateAllKeyPackages(
    afterSequence = 0,
    beforeSequence = Number.POSITIVE_INFINITY,
    stablePubkeys?: readonly string[],
    descending = false,
  ): Iterable<PublishedKeyPackageMetadata> {
    const identities = stablePubkeys && new Set(stablePubkeys);
    const records: PublishedKeyPackageRecord[] = [];
    for (const [identity, keyPackages] of this.keyPackagesByIdentity) {
      if (identities && !identities.has(identity)) {
        continue;
      }
      records.push(...keyPackages);
    }
    records.sort((a, b) =>
      descending ? b.sequence! - a.sequence! : a.sequence! - b.sequence!,
    );
    for (const record of records) {
      if (
        record.sequence! > afterSequence &&
        record.sequence! < beforeSequence
      ) {
        yield record;
      }
    }
  }

  getLastKeyPackageSequence(): number {
    let sequence = 0;
    for (const records of this.keyPackagesByIdentity.values()) {
      sequence = Math.max(sequence, records.at(-1)?.sequence ?? 0);
    }
    return sequence;
  }

  getKeyPackage(keyPackageRef: string): PublishedKeyPackageRecord | null {
    const located = this.findKeyPackage(keyPackageRef);
    if (located) {
      return located.record;
    }

    return null;
  }

  removeKeyPackage(keyPackageRef: string): PublishedKeyPackageRecord | null {
    const located = this.findKeyPackage(keyPackageRef);
    if (!located) {
      return null;
    }

    const { stablePubkey, index, records } = located;
    const [removed] = records.splice(index, 1);
    if (records.length === 0) {
      this.keyPackagesByIdentity.delete(stablePubkey);
    }

    return removed ?? null;
  }

  consumeKeyPackage(identifier: string): PublishedKeyPackageRecord | null {
    const directRecord = this.consumeKeyPackageByReference(identifier);
    if (directRecord) {
      return directRecord;
    }

    return this.consumeKeyPackageByIdentity(identifier);
  }

  storeWelcome(record: WelcomeQueueRecord): WelcomeQueueRecord {
    const stored = { ...record, sequence: this.nextSequence++ };
    const existing =
      this.welcomesByIdentity.get(stored.targetStablePubkey) ?? [];
    existing.push(stored);
    this.welcomesByIdentity.set(stored.targetStablePubkey, existing);

    return stored;
  }

  fetchPendingWelcomes(
    targetStablePubkey: string,
    consumed?: ConsumedWelcomeRef[],
  ): WelcomeQueueRecord[] {
    this.consumePendingWelcomes(targetStablePubkey, consumed ?? []);
    return this.welcomesByIdentity.get(targetStablePubkey) ?? [];
  }

  consumePendingWelcomes(
    targetStablePubkey: string,
    consumed: ConsumedWelcomeRef[],
  ): void {
    if (consumed.length === 0) return;
    const records = this.welcomesByIdentity.get(targetStablePubkey) ?? [];
    const consumedKeys = new Set(
      consumed.map((item) =>
        JSON.stringify([item.keyPackageReference, item.createdAt]),
      ),
    );
    const remaining = records.filter(
      (record) =>
        !consumedKeys.has(
          JSON.stringify([record.keyPackageReference, record.createdAt]),
        ),
    );
    if (remaining.length === 0) {
      this.welcomesByIdentity.delete(targetStablePubkey);
    } else {
      this.welcomesByIdentity.set(targetStablePubkey, remaining);
    }
  }

  *iteratePendingWelcomes(
    targetStablePubkey: string,
    afterSequence = 0,
    beforeSequence = Number.POSITIVE_INFINITY,
  ): Iterable<WelcomeQueueRecord> {
    for (const record of this.welcomesByIdentity.get(targetStablePubkey) ??
      []) {
      if (
        record.sequence! > afterSequence &&
        record.sequence! < beforeSequence
      ) {
        yield record;
      }
    }
  }

  getLastWelcomeSequence(targetStablePubkey: string): number {
    return (
      this.welcomesByIdentity.get(targetStablePubkey)?.at(-1)?.sequence ?? 0
    );
  }

  deleteExpiredWelcomes(maxAgeThreshold: number): number {
    if (maxAgeThreshold <= 0) {
      return 0;
    }

    let deleted = 0;

    for (const [targetStablePubkey, records] of this.welcomesByIdentity) {
      const kept = records.filter(
        (record) => record.createdAt >= maxAgeThreshold,
      );
      deleted += records.length - kept.length;

      if (kept.length === 0) {
        this.welcomesByIdentity.delete(targetStablePubkey);
      } else {
        this.welcomesByIdentity.set(targetStablePubkey, kept);
      }
    }

    return deleted;
  }

  storeJoinRequest(record: JoinRequestRecord): JoinRequestRecord {
    const existing = this.joinRequestsByGroup.get(record.groupId) ?? [];

    const duplicate = existing.find(
      (req) => req.requesterStablePubkey === record.requesterStablePubkey,
    );
    if (duplicate) {
      // Re-request: refresh in place. The consume-ack model retires rows by
      // (group, requester, createdAt), so bumping createdAt evades an admin's
      // already-recorded consume ref and the updated keyPackageRef makes the
      // admin accept with the requester's current key package. Without this a
      // re-request silently returns the stale row and the admin's next fetch
      // consumes it away — making the user send twice.
      duplicate.keyPackageRef = record.keyPackageRef;
      duplicate.createdAt = record.createdAt;
      return { ...duplicate };
    }

    // New row — enforce the per-group cap only on the insert path.
    if (existing.length >= MAX_PENDING_JOIN_REQUESTS_PER_GROUP) {
      throw new Error("Too many pending join requests for this group");
    }

    const stored = { ...record, sequence: this.nextSequence++ };
    existing.push(stored);
    this.joinRequestsByGroup.set(record.groupId, existing);

    return stored;
  }

  fetchPendingJoinRequests(
    groupId: string,
    consumed?: ConsumedJoinRequestRef[],
  ): JoinRequestRecord[] {
    this.consumePendingJoinRequests(groupId, consumed ?? []);
    return this.joinRequestsByGroup.get(groupId) ?? [];
  }

  consumePendingJoinRequests(
    groupId: string,
    consumed: ConsumedJoinRequestRef[],
  ): void {
    if (consumed.length === 0) return;
    const records = this.joinRequestsByGroup.get(groupId) ?? [];
    const consumedKeys = new Set(
      consumed.map((item) =>
        JSON.stringify([item.requesterStablePubkey, item.createdAt]),
      ),
    );
    const remaining = records.filter(
      (record) =>
        !consumedKeys.has(
          JSON.stringify([record.requesterStablePubkey, record.createdAt]),
        ),
    );
    if (remaining.length === 0) {
      this.joinRequestsByGroup.delete(groupId);
    } else {
      this.joinRequestsByGroup.set(groupId, remaining);
    }
  }

  *iteratePendingJoinRequests(
    groupId: string,
    afterSequence = 0,
    beforeSequence = Number.POSITIVE_INFINITY,
  ): Iterable<JoinRequestRecord> {
    for (const record of this.joinRequestsByGroup.get(groupId) ?? []) {
      if (
        record.sequence! > afterSequence &&
        record.sequence! < beforeSequence
      ) {
        yield record;
      }
    }
  }

  getLastJoinRequestSequence(groupId: string): number {
    return this.joinRequestsByGroup.get(groupId)?.at(-1)?.sequence ?? 0;
  }

  fetchManyPendingJoinRequests(
    input: FetchManyPendingJoinRequestsInput,
  ): JoinRequestRecord[] {
    const consumedByGroup = partitionConsumedJoinRequests(input.consumed);
    return input.groups.flatMap((group) =>
      this.fetchPendingJoinRequests(
        group.groupId,
        consumedByGroup.get(group.groupId),
      ),
    );
  }

  deleteExpiredJoinRequests(maxAgeThreshold: number): number {
    if (maxAgeThreshold <= 0) {
      return 0;
    }

    let deleted = 0;

    for (const [groupId, records] of this.joinRequestsByGroup) {
      const kept = records.filter(
        (record) => record.createdAt >= maxAgeThreshold,
      );
      deleted += records.length - kept.length;

      if (kept.length === 0) {
        this.joinRequestsByGroup.delete(groupId);
      } else {
        this.joinRequestsByGroup.set(groupId, kept);
      }
    }

    return deleted;
  }

  appendGroupMessage(params: AppendGroupMessageParams): GroupMessageRecord {
    const group =
      this.groups.get(params.groupId) ?? createGroupLog(params.groupId);

    const record: GroupMessageRecord = {
      cursor: group.nextCursor,
      groupId: params.groupId,
      opaqueMessage: params.opaqueMessage,
      createdAt: params.createdAt,
    };
    group.nextCursor += 1;

    group.messages.push(record);
    group.routing.lastMessageCursor = record.cursor;

    this.groups.set(params.groupId, group);

    return record;
  }

  fetchGroupMessages(input: FetchGroupMessagesInput): GroupMessageRecord[] {
    const messages = this.groups.get(input.groupId)?.messages ?? [];
    const remaining =
      input.afterCursor === undefined
        ? messages
        : messages.filter((record) => record.cursor > input.afterCursor!);
    return input.limit === undefined
      ? remaining
      : remaining.slice(0, input.limit);
  }

  *iterateGroupMessages(
    input: IterateGroupMessagesInput,
  ): Iterable<GroupMessageRecord> {
    for (const record of this.groups.get(input.groupId)?.messages ?? []) {
      if (
        record.cursor > (input.afterCursor ?? 0) &&
        record.cursor < (input.beforeCursor ?? Number.POSITIVE_INFINITY)
      ) {
        yield record;
      }
    }
  }

  fetchManyGroupMessages(
    input: FetchManyGroupMessagesInput,
  ): GroupMessageRecord[] {
    return input.groups.flatMap((group) => this.fetchGroupMessages(group));
  }

  getGroupRouting(groupId: string): GroupRoutingRecord | null {
    return this.groups.get(groupId)?.routing ?? null;
  }

  close(): void {}

  private consumeKeyPackageByIdentity(
    stablePubkey: string,
  ): PublishedKeyPackageRecord | null {
    const records = this.keyPackagesByIdentity.get(stablePubkey);
    if (!records || records.length === 0) {
      return null;
    }

    const regular = records.find((record) => !record.isLastResort);
    if (regular) {
      return this.removeKeyPackage(regular.keyPackageRef);
    }

    return records.at(-1) ?? null;
  }

  private consumeKeyPackageByReference(
    keyPackageRef: string,
  ): PublishedKeyPackageRecord | null {
    const record = this.getKeyPackage(keyPackageRef);
    if (!record) {
      return null;
    }

    return record.isLastResort ? record : this.removeKeyPackage(keyPackageRef);
  }

  private findKeyPackage(keyPackageRef: string):
    | {
        stablePubkey: string;
        index: number;
        records: PublishedKeyPackageRecord[];
        record: PublishedKeyPackageRecord;
      }
    | undefined {
    for (const [
      stablePubkey,
      records,
    ] of this.keyPackagesByIdentity.entries()) {
      const index = records.findIndex(
        (candidate) => candidate.keyPackageRef === keyPackageRef,
      );
      if (index >= 0) {
        return {
          stablePubkey,
          index,
          records,
          record: records[index]!,
        };
      }
    }

    return undefined;
  }
}
