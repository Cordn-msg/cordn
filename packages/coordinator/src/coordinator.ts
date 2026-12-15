import type {
  ConsumedJoinRequestRef,
  ConsumedWelcomeRef,
  FetchManyGroupMessagesInput,
  FetchManyPendingJoinRequestsInput,
  FetchGroupMessagesInput,
  GroupMessageRecord,
  LiveGroupMessageRecord,
  GroupRoutingRecord,
  JoinRequestRecord,
  PostGroupMessageInput,
  PostLiveGroupMessageInput,
  PublishedKeyPackageMetadata,
  PublishedKeyPackageRecord,
  PublishKeyPackageInput,
  IterateGroupMessagesInput,
  StoreJoinRequestInput,
  SubscribeGroupMessagesInput,
  SubscribeManyGroupMessagesInput,
  StoreWelcomeInput,
  WelcomeQueueRecord,
} from "./types.ts";
import type { CoordinatorStorage } from "./storage/storage.ts";
import { InMemoryCoordinatorStorage } from "./storage/inMemoryStorage.ts";
import {
  encodeWelcome,
  isLastResortKeyPackage,
  MAX_COORDINATOR_MLS_PAYLOAD_BYTES,
} from "@cordn/core";

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

export interface CoordinatorOptions {
  storage?: CoordinatorStorage;
  now?: () => number;
  /** Interval in ms between cleanup runs. Set to 0 to disable. Default: 6h
   *  (programmatic/test override; the production cadence is not env-tunable —
   *  only the max-age policy is, via CORDN_MAX_AGE_DAYS). */
  cleanupIntervalMs?: number;
  /** Live records buffered while the backlog replays. Exceeding it aborts the
   *  subscription so the client reconnects from its last cursor. Default:
   *  32 MiB. */
  maxBufferedLiveBytes?: number;
  /** Max age in ms for welcome and join request records. Records older than
   *  this are deleted. Set to 0 or negative to disable (keep forever).
   *  Default: 30 days (2_592_000_000).
   *
   *  Observation (fetch) never deletes; only explicit `consumed` acks or
   *  this ceiling remove records. */
  maxAgeMs?: number;
}

/** Backlog replay paces itself against this many queued-but-unread records,
 *  so a long catch-up is streamed instead of materialized. */
const REPLAY_HIGH_WATER_MARK = 256;

/** Aborts a stream whose consumer stopped reading; it must reconnect from
 *  its last cursor rather than grow the server's memory. */
const TOO_FAR_BEHIND = () =>
  new Error(
    "Subscription fell too far behind; reconnect from your last cursor",
  );

/** Per-subscription live-signal ring bounds. Signals are best-effort: overflow
 *  drops the oldest, never aborts the stream. The byte cap lets any single
 *  valid payload (<= 1 MiB) fit while bounding memory across slow subscribers. */
const MAX_LIVE_SIGNAL_COUNT = 64;
const MAX_LIVE_SIGNAL_BYTES = MAX_COORDINATOR_MLS_PAYLOAD_BYTES;

type StreamRecord = GroupMessageRecord | LiveGroupMessageRecord;

class AsyncMessageQueue implements AsyncIterable<StreamRecord> {
  private readonly values: GroupMessageRecord[] = [];
  private nextValueIndex = 0;
  private unreadBytes = 0;
  private readonly signals: LiveGroupMessageRecord[] = [];
  private signalBytes = 0;
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<StreamRecord>) => void;
    reject: (error: unknown) => void;
  }> = [];
  private readonly spaceWaiters: Array<() => void> = [];
  private closed = false;
  private aborted: unknown = null;
  private readonly maxUnreadBytes: number;
  private readonly onAbort: () => void;

  constructor(
    maxUnreadBytes: number,
    /** Runs on abort so the owner drops the subscriber and its buffers. */
    onAbort: () => void,
  ) {
    this.maxUnreadBytes = maxUnreadBytes;
    this.onAbort = onAbort;
  }

  push(value: GroupMessageRecord): void {
    if (this.closed || this.aborted) {
      return;
    }

    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value, done: false });
      return;
    }

    this.values.push(value);
    this.unreadBytes += value.opaqueMessage.byteLength;
    if (this.unreadBytes > this.maxUnreadBytes) {
      this.abort(TOO_FAR_BEHIND());
    }
  }

  pushSignal(signal: LiveGroupMessageRecord): void {
    if (this.closed || this.aborted) {
      return;
    }

    const size = signal.opaqueMessage.byteLength;
    if (size > MAX_LIVE_SIGNAL_BYTES) {
      return;
    }

    const waiter =
      this.nextValueIndex >= this.values.length
        ? this.waiters.shift()
        : undefined;
    if (waiter) {
      waiter.resolve({ value: signal, done: false });
      return;
    }

    while (
      this.signals.length > 0 &&
      (this.signals.length >= MAX_LIVE_SIGNAL_COUNT ||
        this.signalBytes + size > MAX_LIVE_SIGNAL_BYTES)
    ) {
      const dropped = this.signals.shift()!;
      this.signalBytes -= dropped.opaqueMessage.byteLength;
    }
    this.signals.push(signal);
    this.signalBytes += size;
  }

  close(): void {
    if (this.closed || this.aborted) {
      return;
    }

    this.closed = true;
    this.signals.length = 0;
    this.signalBytes = 0;
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve({ value: undefined, done: true });
    }
    for (const release of this.spaceWaiters.splice(0)) {
      release();
    }
  }

  abort(error: unknown): void {
    if (this.aborted || this.closed) {
      return;
    }

    this.aborted = error;
    this.signals.length = 0;
    this.signalBytes = 0;
    this.onAbort();
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(error);
    }
    for (const release of this.spaceWaiters.splice(0)) {
      release();
    }
  }

  /** Resolves once the consumer has drained below the high-water mark. */
  async reserve(): Promise<void> {
    while (
      this.values.length - this.nextValueIndex >= REPLAY_HIGH_WATER_MARK &&
      !this.closed &&
      !this.aborted
    ) {
      await new Promise<void>((resolve) => {
        this.spaceWaiters.push(resolve);
      });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<StreamRecord> {
    return {
      next: async (): Promise<IteratorResult<StreamRecord>> => {
        if (this.nextValueIndex < this.values.length) {
          const value = this.values[this.nextValueIndex]!;
          this.nextValueIndex += 1;
          this.unreadBytes -= value.opaqueMessage.byteLength;

          if (
            this.nextValueIndex > 1024 &&
            this.nextValueIndex * 2 >= this.values.length
          ) {
            this.values.splice(0, this.nextValueIndex);
            this.nextValueIndex = 0;
          }

          const release = this.spaceWaiters.shift();
          release?.();

          return { value, done: false };
        }

        // shortcut: strict durable priority can starve signals while durable
        // traffic outpaces the writer; add round-robin only if that shows up.
        if (this.signals.length > 0) {
          const signal = this.signals.shift()!;
          this.signalBytes -= signal.opaqueMessage.byteLength;
          return { value: signal, done: false };
        }

        if (this.aborted) {
          throw this.aborted;
        }

        if (this.closed) {
          return { value: undefined, done: true };
        }

        return new Promise<IteratorResult<StreamRecord>>((resolve, reject) => {
          this.waiters.push({ resolve, reject });
        });
      },
      return: async (): Promise<IteratorResult<StreamRecord>> => {
        this.close();
        return { value: undefined, done: true };
      },
    };
  }
}

interface GroupMessageSubscription {
  messages: AsyncIterable<StreamRecord>;
  unsubscribe: () => void;
}

interface GroupMessageSubscriber {
  push(record: GroupMessageRecord): void;
  pushSignal(signal: LiveGroupMessageRecord): void;
  close(): void;
}

export class Coordinator {
  private readonly storage: CoordinatorStorage;
  private readonly now: () => number;
  private readonly groupSubscribers = new Map<
    string,
    Set<GroupMessageSubscriber>
  >();
  // Distinct-subscriber refcount. A multi-group sub joins N group Sets with one
  // subscriber object, so summed Set sizes over-count; this counts each object
  // once. O(1) for getActiveSubscriptionCount.
  private readonly subscriberRefcounts = new Map<
    GroupMessageSubscriber,
    number
  >();
  private readonly cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private readonly maxBufferedLiveBytes: number;
  /** Running backlog replays, awaited by close() so none holds a storage
   *  iterator open when the backend shuts down. */
  private readonly replays = new Set<Promise<void>>();

  constructor(options: CoordinatorOptions = {}) {
    this.storage = options.storage ?? new InMemoryCoordinatorStorage();
    this.now = options.now ?? Date.now;
    this.maxBufferedLiveBytes = options.maxBufferedLiveBytes ?? 33_554_432;

    const intervalMs = options.cleanupIntervalMs ?? 21_600_000; // 6 hours
    if (intervalMs > 0) {
      const maxAgeMs = options.maxAgeMs ?? 2_592_000_000; // 30 days
      this.cleanupTimer = setInterval(() => {
        const threshold = maxAgeMs > 0 ? this.now() - maxAgeMs : 0;
        this.deleteExpiredWelcomes(threshold);
        this.deleteExpiredJoinRequests(threshold);
      }, intervalMs);
      // Allow the timer to not keep the process alive.
      if (this.cleanupTimer && "unref" in this.cleanupTimer) {
        this.cleanupTimer.unref();
      }
    }
  }

  publishKeyPackage(input: PublishKeyPackageInput): PublishedKeyPackageRecord {
    const record: PublishedKeyPackageRecord = {
      stablePubkey: input.stablePubkey,
      keyPackage: input.keyPackage,
      keyPackageRef: input.keyPackageRef,
      isLastResort: isLastResortKeyPackage(input.keyPackage),
      publishedAt: this.now(),
      publicationEvent: input.publicationEvent,
    };

    return this.storage.publishKeyPackage(record);
  }

  listKeyPackagesForIdentity(
    stablePubkey: string,
  ): PublishedKeyPackageRecord[] {
    return this.storage.listKeyPackagesForIdentity(stablePubkey);
  }

  listAllKeyPackages(
    stablePubkeys?: readonly string[],
  ): PublishedKeyPackageMetadata[] {
    return this.storage.listAllKeyPackages(stablePubkeys);
  }

  iterateAllKeyPackages(
    afterSequence?: number,
    beforeSequence?: number,
    stablePubkeys?: readonly string[],
    descending?: boolean,
  ): Iterable<PublishedKeyPackageMetadata> {
    return this.storage.iterateAllKeyPackages(
      afterSequence,
      beforeSequence,
      stablePubkeys,
      descending,
    );
  }

  getLastKeyPackageSequence(): number {
    return this.storage.getLastKeyPackageSequence();
  }

  getKeyPackage(keyPackageRef: string): PublishedKeyPackageRecord | null {
    return this.storage.getKeyPackage(keyPackageRef);
  }

  removeKeyPackage(keyPackageRef: string): PublishedKeyPackageRecord | null {
    return this.storage.removeKeyPackage(keyPackageRef);
  }

  consumeKeyPackage(identifier: string): PublishedKeyPackageRecord | null {
    return this.storage.consumeKeyPackage(identifier);
  }

  storeWelcome(input: StoreWelcomeInput): WelcomeQueueRecord {
    // `consumed` identifies a record by (kp_ref, at). Last-resort KPs are
    // reusable, so make `at` unique within that target/ref even on millisecond
    // clocks and across coordinator restarts. ponytail: queues are TTL-bounded;
    // add a storage max query only if this scan becomes measurable.
    const pending = this.storage.fetchPendingWelcomes(input.targetStablePubkey);
    const encodedWelcome = encodeWelcome(input.welcome);
    const duplicate = pending.find(
      (record) =>
        record.keyPackageReference === input.keyPackageReference &&
        record.joinAfterCursor === input.joinAfterCursor &&
        bytesEqual(encodeWelcome(record.welcome), encodedWelcome),
    );
    if (duplicate) return duplicate;

    const createdAt = pending
      .filter(
        (record) => record.keyPackageReference === input.keyPackageReference,
      )
      .reduce((at, record) => Math.max(at, record.createdAt + 1), this.now());
    const record: WelcomeQueueRecord = {
      targetStablePubkey: input.targetStablePubkey,
      keyPackageReference: input.keyPackageReference,
      welcome: input.welcome,
      createdAt,
      joinAfterCursor: input.joinAfterCursor,
    };

    return this.storage.storeWelcome(record);
  }

  fetchPendingWelcomes(
    targetStablePubkey: string,
    consumed?: ConsumedWelcomeRef[],
  ): WelcomeQueueRecord[] {
    return this.storage.fetchPendingWelcomes(targetStablePubkey, consumed);
  }

  consumePendingWelcomes(
    targetStablePubkey: string,
    consumed: ConsumedWelcomeRef[],
  ): void {
    this.storage.consumePendingWelcomes(targetStablePubkey, consumed);
  }

  iteratePendingWelcomes(
    targetStablePubkey: string,
    afterSequence?: number,
    beforeSequence?: number,
  ): Iterable<WelcomeQueueRecord> {
    return this.storage.iteratePendingWelcomes(
      targetStablePubkey,
      afterSequence,
      beforeSequence,
    );
  }

  getLastWelcomeSequence(targetStablePubkey: string): number {
    return this.storage.getLastWelcomeSequence(targetStablePubkey);
  }

  deleteExpiredWelcomes(maxAgeThreshold: number): number {
    return this.storage.deleteExpiredWelcomes(maxAgeThreshold);
  }

  storeJoinRequest(input: StoreJoinRequestInput): JoinRequestRecord {
    // Join-request acks use (requester pk, at), with the same uniqueness need.
    const createdAt = this.storage
      .fetchPendingJoinRequests(input.groupId)
      .filter(
        (record) =>
          record.requesterStablePubkey === input.requesterStablePubkey,
      )
      .reduce((at, record) => Math.max(at, record.createdAt + 1), this.now());
    const record: JoinRequestRecord = {
      groupId: input.groupId,
      requesterStablePubkey: input.requesterStablePubkey,
      keyPackageRef: input.keyPackageRef,
      createdAt,
    };

    return this.storage.storeJoinRequest(record);
  }

  fetchPendingJoinRequests(
    groupId: string,
    consumed?: ConsumedJoinRequestRef[],
  ): JoinRequestRecord[] {
    return this.storage.fetchPendingJoinRequests(groupId, consumed);
  }

  consumePendingJoinRequests(
    groupId: string,
    consumed: ConsumedJoinRequestRef[],
  ): void {
    this.storage.consumePendingJoinRequests(groupId, consumed);
  }

  iteratePendingJoinRequests(
    groupId: string,
    afterSequence?: number,
    beforeSequence?: number,
  ): Iterable<JoinRequestRecord> {
    return this.storage.iteratePendingJoinRequests(
      groupId,
      afterSequence,
      beforeSequence,
    );
  }

  getLastJoinRequestSequence(groupId: string): number {
    return this.storage.getLastJoinRequestSequence(groupId);
  }

  fetchManyPendingJoinRequests(
    input: FetchManyPendingJoinRequestsInput,
  ): JoinRequestRecord[] {
    return this.storage.fetchManyPendingJoinRequests(input);
  }

  deleteExpiredJoinRequests(maxAgeThreshold: number): number {
    return this.storage.deleteExpiredJoinRequests(maxAgeThreshold);
  }

  async close(): Promise<void> {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }

    for (const subscribers of this.groupSubscribers.values()) {
      for (const subscriber of subscribers) {
        subscriber.close();
      }
    }
    this.groupSubscribers.clear();
    this.subscriberRefcounts.clear();

    // Replays close their storage iterators on the next tick; closing the
    // database while one is still open throws "connection is busy".
    await Promise.all([...this.replays]);
    this.storage.close?.();
  }

  postGroupMessage(input: PostGroupMessageInput): GroupMessageRecord {
    const record = this.storage.appendGroupMessage({
      groupId: input.groupId,
      opaqueMessage: input.opaqueMessage,
      createdAt: this.now(),
    });

    this.publishLiveGroupMessage(record);
    return record;
  }

  postLiveGroupMessage(
    input: PostLiveGroupMessageInput,
  ): LiveGroupMessageRecord {
    return this.postLiveGroupMessages([input])[0]!;
  }

  postLiveGroupMessages(
    inputs: readonly PostLiveGroupMessageInput[],
  ): LiveGroupMessageRecord[] {
    const at = this.now();
    const records: LiveGroupMessageRecord[] = inputs.map((input) => ({
      live: true,
      groupId: input.groupId,
      opaqueMessage: input.opaqueMessage,
      at,
    }));
    for (const record of records) {
      this.publishLiveSignal(record);
    }
    return records;
  }

  fetchGroupMessages(input: FetchGroupMessagesInput): GroupMessageRecord[] {
    return this.storage.fetchGroupMessages(input);
  }

  iterateGroupMessages(
    input: IterateGroupMessagesInput,
  ): Iterable<GroupMessageRecord> {
    return this.storage.iterateGroupMessages(input);
  }

  fetchManyGroupMessages(
    input: FetchManyGroupMessagesInput,
  ): GroupMessageRecord[] {
    return this.storage.fetchManyGroupMessages(input);
  }

  subscribeGroupMessages(
    input: SubscribeGroupMessagesInput,
  ): GroupMessageSubscription {
    return this.subscribeManyGroupMessages({ groups: [input] });
  }

  subscribeManyGroupMessages(
    input: SubscribeManyGroupMessagesInput,
  ): GroupMessageSubscription {
    const cursorsByGroup = new Map<string, number>();
    for (const group of input.groups) {
      cursorsByGroup.set(group.groupId, group.afterCursor ?? 0);
    }
    const groupIds = [...cursorsByGroup.keys()];

    let replayingBacklog = true;
    let stopped = false;
    let liveBytes = 0;
    const liveBuffer: GroupMessageRecord[] = [];

    // An aborted stream is dead even if nobody is reading it, so unregister
    // here: otherwise live posts keep filling a queue no consumer will drain.
    const queue = new AsyncMessageQueue(this.maxBufferedLiveBytes, () => {
      stopped = true;
      liveBuffer.length = 0;
      liveBytes = 0;
      queue.close();
      for (const groupId of groupIds) {
        this.removeGroupSubscriber(groupId, subscriber);
      }
    });

    const emitIfNew = (record: GroupMessageRecord): void => {
      const lastEmittedCursor = cursorsByGroup.get(record.groupId) ?? 0;
      if (record.cursor <= lastEmittedCursor) {
        return;
      }

      cursorsByGroup.set(record.groupId, record.cursor);
      queue.push(record);
    };

    const includeLive = input.includeLive === true;
    const subscriber: GroupMessageSubscriber = {
      close: () => {
        stopped = true;
        queue.close();
      },
      push: (record) => {
        if (!replayingBacklog) {
          emitIfNew(record);
          return;
        }

        liveBuffer.push(record);
        liveBytes += record.opaqueMessage.byteLength;
        if (liveBytes > this.maxBufferedLiveBytes) {
          queue.abort(TOO_FAR_BEHIND());
        }
      },
      pushSignal: (signal) => {
        // Mid-replay signals are dropped, never buffered (spec 2.3).
        if (!includeLive || stopped || replayingBacklog) {
          return;
        }
        queue.pushSignal(signal);
      },
    };

    // Subscribe before reading backlog so a post that lands mid-setup is
    // buffered rather than lost between the snapshot and the first write.
    for (const groupId of groupIds) {
      this.addGroupSubscriber(groupId, subscriber);
    }

    const replay = (async () => {
      try {
        for (const groupId of groupIds) {
          for (const record of this.iterateGroupMessages({
            groupId,
            afterCursor: cursorsByGroup.get(groupId) ?? 0,
          })) {
            if (stopped) {
              return;
            }

            await queue.reserve();
            emitIfNew(record);
          }
        }

        replayingBacklog = false;
        const buffered = liveBuffer.splice(0);
        liveBytes = 0;
        for (const record of buffered) {
          emitIfNew(record);
        }
      } catch (error) {
        queue.abort(error);
      }
    })();
    this.replays.add(replay);
    void replay.then(
      () => this.replays.delete(replay),
      () => this.replays.delete(replay),
    );

    return {
      messages: queue,
      unsubscribe: () => {
        subscriber.close();
        for (const groupId of groupIds) {
          this.removeGroupSubscriber(groupId, subscriber);
        }
      },
    };
  }

  private addGroupSubscriber(
    groupId: string,
    subscriber: GroupMessageSubscriber,
  ): void {
    let subscribers = this.groupSubscribers.get(groupId);
    if (!subscribers) {
      subscribers = new Set();
      this.groupSubscribers.set(groupId, subscribers);
    }

    subscribers.add(subscriber);
    this.subscriberRefcounts.set(
      subscriber,
      (this.subscriberRefcounts.get(subscriber) ?? 0) + 1,
    );
  }

  private removeGroupSubscriber(
    groupId: string,
    subscriber: GroupMessageSubscriber,
  ): void {
    const subscribers = this.groupSubscribers.get(groupId);
    if (!subscribers) {
      return;
    }

    if (subscribers.delete(subscriber)) {
      const next = (this.subscriberRefcounts.get(subscriber) ?? 0) - 1;
      if (next <= 0) {
        this.subscriberRefcounts.delete(subscriber);
      } else {
        this.subscriberRefcounts.set(subscriber, next);
      }
    }
    if (subscribers.size === 0) {
      this.groupSubscribers.delete(groupId);
    }
  }

  private publishLiveGroupMessage(record: GroupMessageRecord): void {
    const subscribers = this.groupSubscribers.get(record.groupId);
    if (!subscribers) {
      return;
    }

    for (const subscriber of subscribers) {
      subscriber.push(record);
    }
  }

  private publishLiveSignal(record: LiveGroupMessageRecord): void {
    const subscribers = this.groupSubscribers.get(record.groupId);
    if (!subscribers) {
      return;
    }

    for (const subscriber of subscribers) {
      subscriber.pushSignal(record);
    }
  }

  getGroupRouting(groupId: string): GroupRoutingRecord | null {
    return this.storage.getGroupRouting(groupId);
  }

  getActiveSubscriptionCount(): number {
    return this.subscriberRefcounts.size;
  }
}

export function createCoordinator(
  options: CoordinatorOptions = {},
): Coordinator {
  return new Coordinator(options);
}
