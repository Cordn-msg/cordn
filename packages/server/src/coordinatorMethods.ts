import { McpServer } from "@contextvm/mcp-sdk/server/mcp";
import type { OpenStreamWriter } from "@contextvm/sdk/transport";
import type { RequestHandlerExtra } from "@contextvm/mcp-sdk/shared/protocol";
import type {
  ServerNotification,
  ServerRequest,
} from "@contextvm/mcp-sdk/types.js";
import type { NostrEvent } from "nostr-tools";
import type { z } from "zod";
import {
  isDefaultCredential,
  keyPackageDecoder,
  type KeyPackage,
  type Welcome,
} from "ts-mls";

import {
  isLastResortKeyPackage,
  MAX_COORDINATOR_KEY_PACKAGE_BYTES,
  MAX_COORDINATOR_LIVE_BATCH_BYTES,
  MAX_COORDINATOR_MLS_PAYLOAD_BYTES,
  normalizePubkeyReference,
  type LiveGroupMessage,
} from "@cordn/core";
import type {
  GroupMessageRecord,
  JoinRequestRecord,
  LiveGroupMessageRecord,
  WelcomeQueueRecord,
} from "@cordn/coordinator";
import { Coordinator } from "@cordn/coordinator";
import {
  consumeKeyPackageInputSchema,
  consumeKeyPackageOutputSchema,
  COORDINATOR_METHODS,
  fetchManyGroupMessagesInputSchema,
  fetchManyGroupMessagesOutputSchema,
  fetchManyPendingJoinRequestsInputSchema,
  fetchManyPendingJoinRequestsOutputSchema,
  fetchPendingWelcomesInputSchema,
  fetchPendingWelcomesOutputSchema,
  groupMessageSchema,
  listAvailableKeyPackagesInputSchema,
  listAvailableKeyPackagesOutputSchema,
  postGroupMessageInputSchema,
  postGroupMessageOutputSchema,
  postLiveGroupMessageInputSchema,
  postLiveGroupMessageOutputSchema,
  postLiveGroupMessagesInputSchema,
  postLiveGroupMessagesOutputSchema,
  publishKeyPackageInputSchema,
  publishKeyPackageOutputSchema,
  removeKeyPackagesInputSchema,
  removeKeyPackagesOutputSchema,
  storeJoinRequestInputSchema,
  storeJoinRequestOutputSchema,
  storeWelcomeInputSchema,
  storeWelcomeOutputSchema,
  subscribeManyGroupMessagesInputSchema,
  subscribeManyGroupMessagesOutputSchema,
} from "@cordn/core";
import { decodeExact, decodeWelcome, encodeWelcome } from "@cordn/core";
import { assertNonEmptyBase64, encodeBase64 } from "@cordn/core";
import {
  TokenBucketRateLimiter,
  type TokenBucketRateLimitConfig,
} from "./rateLimit.ts";
import { consoleServerLogger, type ServerLogger } from "./logger.ts";

type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;
export type ResolveRequestEvent = (requestEventId: string) => NostrEvent | null;
const credentialIdentityDecoder = new TextDecoder();

export interface AbuseProtectionOptions {
  rateLimit: TokenBucketRateLimitConfig;
  /** Server-wide ceiling on inbound MLS payload bytes. One shared bucket, so
   *  a cheap new identity cannot bypass it. */
  inboundByteRate?: TokenBucketRateLimitConfig;
  keyPackageQuota: {
    maxPerIdentity: number;
    maxLastResortPerIdentity: number;
  };
  logRejections: boolean;
}

const GLOBAL_INBOUND_BUCKET = "inbound-bytes";

function decodeKeyPackageBase64(kp_64: string): KeyPackage {
  try {
    return decodeExact(
      assertNonEmptyBase64(kp_64, "kp_64", MAX_COORDINATOR_KEY_PACKAGE_BYTES),
      keyPackageDecoder,
      "kp_64",
    );
  } catch {
    throw new Error("Invalid kp_64");
  }
}

function decodeWelcomeBase64(welcome_64: string): Welcome {
  try {
    return decodeWelcome(
      assertNonEmptyBase64(
        welcome_64,
        "welcome_64",
        MAX_COORDINATOR_MLS_PAYLOAD_BYTES,
      ),
      "welcome_64",
    );
  } catch {
    throw new Error("Invalid welcome_64");
  }
}

function encodeWelcomeBase64(welcome: Welcome): string {
  return encodeBase64(encodeWelcome(welcome));
}

function decodeOpaqueMessageBase64(msg_64: string): Uint8Array {
  try {
    return assertNonEmptyBase64(
      msg_64,
      "msg_64",
      MAX_COORDINATOR_MLS_PAYLOAD_BYTES,
    );
  } catch {
    throw new Error("Invalid msg_64");
  }
}

function requireClientPubkey(extra: ToolExtra): string {
  const clientPubkey = extra._meta?.clientPubkey;
  if (typeof clientPubkey !== "string" || clientPubkey.length === 0) {
    throw new Error("Missing injected client pubkey");
  }

  return clientPubkey;
}

function getRequestEventId(extra: ToolExtra): string | null {
  const requestEventId = extra._meta?.requestEventId;
  return typeof requestEventId === "string" && requestEventId.length > 0
    ? requestEventId
    : null;
}

function readStablePubkeyFromCredential(keyPackage: KeyPackage): string {
  const credential = keyPackage.leafNode.credential;
  if (
    !isDefaultCredential(credential) ||
    credential.credentialType !== 1 ||
    !("identity" in credential)
  ) {
    throw new Error("Only BasicCredential key packages are supported");
  }

  return credentialIdentityDecoder.decode(credential.identity);
}

async function verifyPublishedKeyPackageBinding(params: {
  clientPubkey: string;
  publicationEvent: NostrEvent;
  keyPackage: KeyPackage;
}): Promise<string> {
  // Signature already verified upstream by the SDK's ServerEventPipeline
  // (the identity-forgery fix); re-running schnorr here is redundant work.
  if (params.publicationEvent.pubkey !== params.clientPubkey) {
    throw new Error(
      "Publication event signer does not match injected client pubkey",
    );
  }

  const stablePubkey = readStablePubkeyFromCredential(params.keyPackage);
  if (stablePubkey !== params.publicationEvent.pubkey) {
    throw new Error(
      "Key package credential identity does not match publication event signer",
    );
  }

  return stablePubkey;
}

/** Canonicalize the caller's search identities so every continuation keeps
 *  the same filter in the form the coordinator indexes. */
function normalizeSearchPubkeys(
  search: readonly string[] | undefined,
): string[] | undefined {
  if (search === undefined) {
    return undefined;
  }

  return [...new Set(search.map((value) => normalizePubkeyReference(value)))];
}

function mapAvailableKeyPackage(record: {
  stablePubkey: string;
  keyPackageRef: string;
  isLastResort: boolean;
  publishedAt: number;
}) {
  return {
    pk: record.stablePubkey,
    kp_ref: record.keyPackageRef,
    last_resort: record.isLastResort,
    at: record.publishedAt,
  };
}

function mapPendingWelcome(record: WelcomeQueueRecord) {
  return {
    kp_ref: record.keyPackageReference,
    welcome_64: encodeWelcomeBase64(record.welcome),
    at: record.createdAt,
    after: record.joinAfterCursor,
  };
}

function mapPendingJoinRequest(record: JoinRequestRecord) {
  return {
    gid: record.groupId,
    pk: record.requesterStablePubkey,
    kp_ref: record.keyPackageRef,
    at: record.createdAt,
  };
}

function getOpenStreamWriter(extra: ToolExtra): OpenStreamWriter {
  const stream = (extra._meta as { stream?: OpenStreamWriter } | undefined)
    ?.stream;

  if (!stream) {
    throw new Error("Expected open stream writer in _meta.stream");
  }

  return stream;
}

/** Maps a GroupMessageRecord to the wire format. */
function mapGroupMessage(
  record: Pick<
    GroupMessageRecord,
    "cursor" | "groupId" | "opaqueMessage" | "createdAt"
  >,
): z.infer<typeof groupMessageSchema> {
  return {
    cursor: record.cursor,
    gid: record.groupId,
    msg_64: encodeBase64(record.opaqueMessage),
    at: record.createdAt,
  };
}

// Live messages fan out to every subscribed client; the coordinator pushes the
// same record reference into each subscriber's queue. Cache the wire string per
// record so base64 + JSON.stringify run once per message, not once per
// subscriber. Backlog fetches return fresh objects per client and miss this
// cache by design -- only live fanout benefits.
// ponytail: WeakMap so entries GC with the record once queues drain; bounded by
// in-flight messages, not message history.
const wireMessageByRecord = new WeakMap<GroupMessageRecord, string>();
const COORDINATOR_PAGE_MAX_BYTES = 256 * 1024;
const textEncoder = new TextEncoder();

function jsonBytes(value: unknown): number {
  return textEncoder.encode(JSON.stringify(value)).byteLength + 1;
}

function createPageCollector<R>(limit: number) {
  const items: R[] = [];
  let bytes = 0;

  return {
    get items() {
      return items;
    },
    collect<T>(records: Iterable<T>, map: (record: T) => R) {
      let last: T | undefined;
      let hasMore = false;
      for (const record of records) {
        if (items.length >= limit) {
          hasMore = true;
          break;
        }
        const item = map(record);
        const size = jsonBytes(item);
        if (items.length > 0 && bytes + size > COORDINATOR_PAGE_MAX_BYTES) {
          hasMore = true;
          break;
        }
        items.push(item);
        bytes += size;
        last = record;
      }
      return { last, hasMore };
    },
  };
}

interface StoragePageCursor {
  afterSequence: number;
  beforeSequence: number;
}

function decodeStorageCursor(
  cursor: string | undefined,
  initialBeforeSequence?: number,
): StoragePageCursor {
  if (cursor === undefined) {
    if (initialBeforeSequence === undefined) {
      throw new Error("Missing pagination snapshot");
    }
    return { afterSequence: 0, beforeSequence: initialBeforeSequence };
  }

  const parts = cursor.split(":");
  const afterSequence = Number(parts[0]);
  const beforeSequence = Number(parts[1]);
  if (
    parts.length !== 2 ||
    !Number.isSafeInteger(afterSequence) ||
    !Number.isSafeInteger(beforeSequence) ||
    afterSequence < 0 ||
    beforeSequence <= 0 ||
    String(afterSequence) !== parts[0] ||
    String(beforeSequence) !== parts[1]
  ) {
    throw new Error("Invalid pagination cursor");
  }
  return { afterSequence, beforeSequence };
}

function encodeStorageCursor(
  afterSequence: number,
  beforeSequence: number,
): string {
  return `${afterSequence}:${beforeSequence}`;
}

function encodeStorageRecordCursor(
  record: { sequence?: number },
  beforeSequence: number,
): string {
  if (record.sequence === undefined) {
    throw new Error("Storage record is missing its pagination sequence");
  }
  return encodeStorageCursor(record.sequence, beforeSequence);
}

function encodeWireMessage(record: GroupMessageRecord): string {
  const cached = wireMessageByRecord.get(record);
  if (cached !== undefined) {
    return cached;
  }

  const encoded = JSON.stringify(mapGroupMessage(record));
  wireMessageByRecord.set(record, encoded);
  return encoded;
}

function mapLiveGroupMessage(
  record: Pick<LiveGroupMessageRecord, "groupId" | "opaqueMessage" | "at">,
): LiveGroupMessage {
  return {
    live: true,
    gid: record.groupId,
    msg_64: encodeBase64(record.opaqueMessage),
    at: record.at,
  };
}

const wireLiveMessageByRecord = new WeakMap<LiveGroupMessageRecord, string>();

function encodeWireLiveMessage(record: LiveGroupMessageRecord): string {
  const cached = wireLiveMessageByRecord.get(record);
  if (cached !== undefined) {
    return cached;
  }

  const encoded = JSON.stringify(mapLiveGroupMessage(record));
  wireLiveMessageByRecord.set(record, encoded);
  return encoded;
}

export class CoordinatorAdapter {
  private readonly coordinator: Coordinator;
  private readonly resolveRequestEvent?: ResolveRequestEvent;
  private readonly rateLimiter: TokenBucketRateLimiter;
  private readonly inboundByteLimiter: TokenBucketRateLimiter;
  private readonly abuseProtection: AbuseProtectionOptions;
  private readonly logger: ServerLogger;
  private readonly metrics = new Map<string, number>();

  constructor(
    coordinator: Coordinator,
    resolveRequestEvent?: ResolveRequestEvent,
    abuseProtection?: AbuseProtectionOptions,
    logger: ServerLogger = consoleServerLogger,
  ) {
    this.coordinator = coordinator;
    this.resolveRequestEvent = resolveRequestEvent;
    this.abuseProtection = abuseProtection ?? {
      rateLimit: {
        enabled: true,
        refillPerMinute: 500,
        burst: 160,
        idleTtlMs: 3_600_000,
      },
      keyPackageQuota: {
        maxPerIdentity: 50,
        maxLastResortPerIdentity: 1,
      },
      logRejections: true,
    };
    this.rateLimiter = new TokenBucketRateLimiter(
      this.abuseProtection.rateLimit,
    );
    this.inboundByteLimiter = new TokenBucketRateLimiter(
      this.abuseProtection.inboundByteRate ?? {
        enabled: true,
        refillPerMinute: 32 * 1024 * 1024,
        burst: 8 * 1024 * 1024,
        idleTtlMs: 0,
      },
    );
    this.logger = logger;
  }

  async close(): Promise<void> {
    this.rateLimiter.close();
    this.inboundByteLimiter.close();
    // Drains replay iterators before the storage backend goes away.
    await this.coordinator.close();
  }

  /** Reject before decoding when one caller (or many) would exceed the
   *  server-wide inbound byte ceiling. */
  private chargeInboundBytes(methodName: string, bytes: number): void {
    if (
      this.inboundByteLimiter.check(GLOBAL_INBOUND_BUCKET, Date.now(), bytes)
    ) {
      return;
    }

    if (this.abuseProtection.logRejections) {
      this.logger.warn(
        { type: "inbound_bytes", method: methodName, bytes },
        "cordn abuse protection rejection",
      );
    }

    throw new Error("Inbound byte budget exceeded");
  }

  private recordOperation(methodName: string): void {
    const count = (this.metrics.get(methodName) ?? 0) + 1;
    this.metrics.set(methodName, count);
    this.logger.debug(
      { type: "operation", method: methodName, count },
      "cordn operation",
    );
  }

  assertWithinRateLimit(extra: ToolExtra, methodName: string): void {
    const clientPubkey = requireClientPubkey(extra);
    if (this.rateLimiter.check(clientPubkey)) {
      return;
    }

    if (this.abuseProtection.logRejections) {
      this.logger.warn(
        {
          type: "rate_limit",
          method: methodName,
          clientPubkey: `${clientPubkey.slice(0, 12)}…`,
        },
        "cordn abuse protection rejection",
      );
    }

    throw new Error("Rate limit exceeded");
  }

  /** Decide which stored key packages the incoming one replaces, rejecting
   *  the publish first. Nothing is deleted until every check has passed, so a
   *  rejected publish can never destroy an existing last-resort package. */
  private planKeyPackageEviction(
    stablePubkey: string,
    incomingKeyPackage: KeyPackage,
  ): string[] {
    const records = this.coordinator.listKeyPackagesForIdentity(stablePubkey);
    const maxPerIdentity = this.abuseProtection.keyPackageQuota.maxPerIdentity;
    const maxLastResortPerIdentity =
      this.abuseProtection.keyPackageQuota.maxLastResortPerIdentity;

    if (!isLastResortKeyPackage(incomingKeyPackage)) {
      if (maxPerIdentity > 0 && records.length >= maxPerIdentity) {
        this.logQuotaRejection(
          stablePubkey,
          "max key packages per identity exceeded",
        );
        throw new Error("Key package quota exceeded");
      }

      return [];
    }

    const existingLastResortRecords = records.filter(
      (record) => record.isLastResort,
    );
    // 0 means no last-resort limit, as it does for the total quota. They all
    // still count toward that total, or the ceiling would silently not hold.
    const lastResortUnlimited = maxLastResortPerIdentity <= 0;
    const retainedLastResortRecords = lastResortUnlimited
      ? existingLastResortRecords.length
      : Math.min(
          existingLastResortRecords.length,
          maxLastResortPerIdentity - 1,
        );
    const nonLastResortCount =
      records.length - existingLastResortRecords.length;

    if (
      maxPerIdentity > 0 &&
      nonLastResortCount + retainedLastResortRecords + 1 > maxPerIdentity
    ) {
      this.logQuotaRejection(
        stablePubkey,
        "max key packages per identity exceeded",
      );
      throw new Error("Key package quota exceeded");
    }

    const excess = lastResortUnlimited
      ? 0
      : existingLastResortRecords.length - maxLastResortPerIdentity + 1;

    return excess > 0
      ? existingLastResortRecords
          .slice(0, excess)
          .map((record) => record.keyPackageRef)
      : [];
  }

  private logQuotaRejection(clientPubkey: string, reason: string): void {
    if (!this.abuseProtection.logRejections) {
      return;
    }

    this.logger.warn(
      {
        type: "key_package_quota",
        reason,
        clientPubkey: `${clientPubkey.slice(0, 12)}…`,
      },
      "cordn abuse protection rejection",
    );
  }

  async publishKeyPackage(
    input: z.infer<typeof publishKeyPackageInputSchema>,
    extra: ToolExtra,
  ) {
    const clientPubkey = requireClientPubkey(extra);
    this.chargeInboundBytes(
      COORDINATOR_METHODS.publishKeyPackage,
      input.kp_64.length,
    );
    const keyPackage = decodeKeyPackageBase64(input.kp_64);
    const requestEventId = getRequestEventId(extra);
    const publicationEvent = requestEventId
      ? this.resolveRequestEvent?.(requestEventId)
      : undefined;
    if (!publicationEvent) {
      throw new Error("Missing publication event");
    }

    const stablePubkey = await verifyPublishedKeyPackageBinding({
      clientPubkey,
      publicationEvent,
      keyPackage,
    });

    // Storage rejects a duplicate ref on insert; checking first keeps a failed
    // publish from evicting the last-resort package it was meant to replace.
    if (this.coordinator.getKeyPackage(input.kp_ref)) {
      throw new Error(`Key package ref already published: ${input.kp_ref}`);
    }

    const evictions = this.planKeyPackageEviction(stablePubkey, keyPackage);

    // Insert first: any storage failure must leave the packages it replaces
    // intact, and a rejected publish must never destroy a last-resort key.
    const record = this.coordinator.publishKeyPackage({
      stablePubkey,
      keyPackageRef: input.kp_ref,
      keyPackage,
      publicationEvent,
    });

    for (const keyPackageRef of evictions) {
      this.coordinator.removeKeyPackage(keyPackageRef);
    }

    this.recordOperation("publishKeyPackage");

    return {
      content: [],
      structuredContent: {
        kp_ref: record.keyPackageRef,
        last_resort: record.isLastResort,
        at: record.publishedAt,
      },
    };
  }

  consumeKeyPackage(input: z.infer<typeof consumeKeyPackageInputSchema>) {
    // no extra available here; enforced in registration wrapper
    const record = this.coordinator.consumeKeyPackage(input.id);

    this.recordOperation("consumeKeyPackage");

    return {
      content: [],
      structuredContent: {
        keyPackage: record
          ? {
              pk: record.stablePubkey,
              kp_ref: record.keyPackageRef,
              last_resort: record.isLastResort,
              at: record.publishedAt,
              event: record.publicationEvent,
            }
          : null,
      },
    };
  }

  listAvailableKeyPackages(
    input: z.infer<typeof listAvailableKeyPackagesInputSchema>,
  ) {
    const search = normalizeSearchPubkeys(input.search);

    // no extra available here; enforced in registration wrapper
    if (input.limit === undefined) {
      return {
        content: [],
        structuredContent: {
          keyPackages: this.coordinator
            .listAllKeyPackages(search)
            .map(mapAvailableKeyPackage),
        },
      };
    }

    const page = createPageCollector<ReturnType<typeof mapAvailableKeyPackage>>(
      input.limit,
    );
    const cursor = decodeStorageCursor(
      input.cursor,
      input.cursor === undefined
        ? this.coordinator.getLastKeyPackageSequence() + 1
        : undefined,
    );
    // Bounded reads are newest-first: the latest key packages are the ones a
    // person can actually be invited with. Legacy no-limit responses keep
    // their ascending storage order.
    const result = page.collect(
      this.coordinator.iterateAllKeyPackages(
        cursor.afterSequence,
        cursor.beforeSequence,
        search,
        true,
      ),
      mapAvailableKeyPackage,
    );

    return {
      content: [],
      structuredContent: {
        keyPackages: page.items,
        ...(result.hasMore && result.last
          ? {
              next: {
                ...(search ? { search } : {}),
                // Descending pages move the exclusive upper bound down; the
                // lower bound stays at 0.
                cursor: encodeStorageCursor(0, result.last.sequence!),
                limit: input.limit,
              },
            }
          : {}),
      },
    };
  }

  removeKeyPackages(
    input: z.infer<typeof removeKeyPackagesInputSchema>,
    extra: ToolExtra,
  ) {
    const clientPubkey = requireClientPubkey(extra);
    const records = input.kp_refs.map((kp_ref) => {
      const record = this.coordinator.getKeyPackage(kp_ref);
      if (!record) {
        throw new Error(`Unknown key package ref: ${kp_ref}`);
      }

      if (record.stablePubkey !== clientPubkey) {
        throw new Error(`Unauthorized key package ref: ${kp_ref}`);
      }

      return record;
    });

    this.recordOperation("removeKeyPackages");

    return {
      content: [],
      structuredContent: {
        kp_refs: records.map((record) => {
          return (
            this.coordinator.removeKeyPackage(record.keyPackageRef)
              ?.keyPackageRef ?? record.keyPackageRef
          );
        }),
      },
    };
  }

  fetchPendingWelcomes(
    input: z.infer<typeof fetchPendingWelcomesInputSchema>,
    extra: ToolExtra,
  ) {
    const targetStablePubkey = requireClientPubkey(extra);
    const consumed = input.consumed?.map((item) => ({
      keyPackageReference: item.kp_ref,
      createdAt: item.at,
    }));

    if (input.limit === undefined) {
      return {
        content: [],
        structuredContent: {
          welcomes: this.coordinator
            .fetchPendingWelcomes(targetStablePubkey, consumed)
            .map(mapPendingWelcome),
        },
      };
    }

    this.coordinator.consumePendingWelcomes(targetStablePubkey, consumed ?? []);
    const page = createPageCollector<ReturnType<typeof mapPendingWelcome>>(
      input.limit,
    );
    const cursor = decodeStorageCursor(
      input.cursor,
      input.cursor === undefined
        ? this.coordinator.getLastWelcomeSequence(targetStablePubkey) + 1
        : undefined,
    );
    const result = page.collect(
      this.coordinator.iteratePendingWelcomes(
        targetStablePubkey,
        cursor.afterSequence,
        cursor.beforeSequence,
      ),
      mapPendingWelcome,
    );
    return {
      content: [],
      structuredContent: {
        welcomes: page.items,
        ...(result.hasMore && result.last
          ? {
              next: {
                cursor: encodeStorageRecordCursor(
                  result.last,
                  cursor.beforeSequence,
                ),
                limit: input.limit,
              },
            }
          : {}),
      },
    };
  }

  storeWelcome(input: z.infer<typeof storeWelcomeInputSchema>) {
    // no extra available here; enforced in registration wrapper
    this.chargeInboundBytes(
      COORDINATOR_METHODS.storeWelcome,
      input.welcome_64.length,
    );
    const record = this.coordinator.storeWelcome({
      targetStablePubkey: input.target_pk,
      keyPackageReference: input.kp_ref,
      welcome: decodeWelcomeBase64(input.welcome_64),
      joinAfterCursor: input.after,
    });

    this.recordOperation("storeWelcome");

    return {
      content: [],
      structuredContent: {
        at: record.createdAt,
      },
    };
  }

  storeJoinRequest(
    input: z.infer<typeof storeJoinRequestInputSchema>,
    extra: ToolExtra,
  ) {
    const clientPubkey = requireClientPubkey(extra);

    const keyPackageRecord = this.coordinator.getKeyPackage(input.kp_ref);
    if (!keyPackageRecord) {
      throw new Error("Unknown key package ref");
    }

    if (keyPackageRecord.stablePubkey !== clientPubkey) {
      throw new Error("Unauthorized key package ref");
    }

    const record = this.coordinator.storeJoinRequest({
      groupId: input.gid,
      requesterStablePubkey: clientPubkey,
      keyPackageRef: input.kp_ref,
    });

    this.recordOperation("storeJoinRequest");

    return {
      content: [],
      structuredContent: {
        at: record.createdAt,
      },
    };
  }

  fetchManyPendingJoinRequests(
    input: z.infer<typeof fetchManyPendingJoinRequestsInputSchema>,
  ) {
    // no extra available here; enforced in registration wrapper
    const requestedGroups = new Set(input.groups.map((group) => group.gid));
    if (input.consumed?.some((item) => !requestedGroups.has(item.gid))) {
      throw new Error("Consumed join request belongs to an unrequested group");
    }
    const consumed = input.consumed?.map((item) => ({
      groupId: item.gid,
      requesterStablePubkey: item.pk,
      createdAt: item.at,
    }));

    if (input.limit === undefined) {
      const records = this.coordinator.fetchManyPendingJoinRequests({
        groups: input.groups.map((group) => ({ groupId: group.gid })),
        consumed,
      });

      this.recordOperation("fetchManyPendingJoinRequests");
      return {
        content: [],
        structuredContent: { requests: records.map(mapPendingJoinRequest) },
      };
    }

    for (const group of input.groups) {
      this.coordinator.consumePendingJoinRequests(
        group.gid,
        consumed
          ?.filter((item) => item.groupId === group.gid)
          .map((item) => ({
            requesterStablePubkey: item.requesterStablePubkey,
            createdAt: item.createdAt,
          })) ?? [],
      );
    }

    const page = createPageCollector<ReturnType<typeof mapPendingJoinRequest>>(
      input.limit,
    );
    const nextGroups: z.infer<
      typeof fetchManyPendingJoinRequestsInputSchema
    >["groups"] = [];
    let stopped = false;

    const groups = input.groups.map((group) => ({
      gid: group.gid,
      ...decodeStorageCursor(
        group.cursor,
        group.cursor === undefined
          ? this.coordinator.getLastJoinRequestSequence(group.gid) + 1
          : undefined,
      ),
    }));

    for (const group of groups) {
      if (stopped || page.items.length >= input.limit) {
        stopped = true;
        nextGroups.push({
          gid: group.gid,
          cursor: encodeStorageCursor(
            group.afterSequence,
            group.beforeSequence,
          ),
        });
        continue;
      }
      const result = page.collect(
        this.coordinator.iteratePendingJoinRequests(
          group.gid,
          group.afterSequence,
          group.beforeSequence,
        ),
        mapPendingJoinRequest,
      );
      if (result.hasMore) {
        stopped = true;
        // No record was taken from this group when its first record alone
        // exceeds what is left of the page byte budget; keep its position.
        nextGroups.push({
          gid: group.gid,
          cursor: result.last
            ? encodeStorageRecordCursor(result.last, group.beforeSequence)
            : encodeStorageCursor(group.afterSequence, group.beforeSequence),
        });
      }
    }

    this.recordOperation("fetchManyPendingJoinRequests");
    return {
      content: [],
      structuredContent: {
        requests: page.items,
        ...(nextGroups.length > 0
          ? { next: { groups: nextGroups, limit: input.limit } }
          : {}),
      },
    };
  }

  postGroupMessage(input: z.infer<typeof postGroupMessageInputSchema>) {
    this.chargeInboundBytes(
      COORDINATOR_METHODS.postGroupMessage,
      input.msg_64.length,
    );
    const record = this.coordinator.postGroupMessage({
      opaqueMessage: decodeOpaqueMessageBase64(input.msg_64),
      groupId: input.gid,
    });

    this.recordOperation("postGroupMessage");

    return {
      content: [],
      structuredContent: {
        cursor: record.cursor,
        gid: record.groupId,
        at: record.createdAt,
      },
    };
  }

  postLiveGroupMessage(input: z.infer<typeof postLiveGroupMessageInputSchema>) {
    this.chargeInboundBytes(
      COORDINATOR_METHODS.postLiveGroupMessage,
      input.msg_64.length,
    );
    const record = this.coordinator.postLiveGroupMessage({
      opaqueMessage: decodeOpaqueMessageBase64(input.msg_64),
      groupId: input.gid,
    });

    this.recordOperation("postLiveGroupMessage");

    return {
      content: [],
      structuredContent: {
        gid: record.groupId,
        at: record.at,
      },
    };
  }

  postLiveGroupMessages(
    input: z.infer<typeof postLiveGroupMessagesInputSchema>,
  ) {
    this.chargeInboundBytes(
      COORDINATOR_METHODS.postLiveGroupMessages,
      input.signals.reduce((total, signal) => total + signal.msg_64.length, 0),
    );

    // Validate and decode every item before fanning any out (all-or-nothing),
    // then enforce the decoded total the base64-length bound only approximates.
    let decodedBytes = 0;
    const signals = input.signals.map((signal) => {
      const opaqueMessage = decodeOpaqueMessageBase64(signal.msg_64);
      decodedBytes += opaqueMessage.byteLength;
      return { groupId: signal.gid, opaqueMessage };
    });
    if (decodedBytes > MAX_COORDINATOR_LIVE_BATCH_BYTES) {
      throw new Error(
        `Invalid msg_64: batch payload exceeds ${MAX_COORDINATOR_LIVE_BATCH_BYTES} bytes`,
      );
    }

    const records = this.coordinator.postLiveGroupMessages(signals);

    this.recordOperation("postLiveGroupMessages");

    return {
      content: [],
      structuredContent: {
        signals: records.map((record) => ({
          gid: record.groupId,
          at: record.at,
        })),
      },
    };
  }

  fetchManyGroupMessages(
    input: z.infer<typeof fetchManyGroupMessagesInputSchema>,
  ) {
    if (input.limit === undefined) {
      const records = this.coordinator.fetchManyGroupMessages({
        groups: input.groups.map((group) => ({
          groupId: group.gid,
          afterCursor: group.after,
        })),
      });

      this.recordOperation("fetchManyGroupMessages");
      return {
        content: [],
        structuredContent: { messages: records.map(mapGroupMessage) },
      };
    }

    const page = createPageCollector<ReturnType<typeof mapGroupMessage>>(
      input.limit,
    );
    const nextGroups: z.infer<
      typeof fetchManyGroupMessagesInputSchema
    >["groups"] = [];
    let stopped = false;

    const groups = input.groups.map((group) => ({
      ...group,
      before:
        group.before ??
        (this.coordinator.getGroupRouting(group.gid)?.lastMessageCursor ?? 0) +
          1,
    }));

    for (const group of groups) {
      if (stopped || page.items.length >= input.limit) {
        stopped = true;
        nextGroups.push(group);
        continue;
      }

      const result = page.collect(
        this.coordinator.iterateGroupMessages({
          groupId: group.gid,
          afterCursor: group.after,
          beforeCursor: group.before,
        }),
        mapGroupMessage,
      );
      if (result.hasMore) {
        stopped = true;
        // Byte budget spent by earlier groups: this group contributed nothing,
        // so continue from where it started rather than from a missing record.
        nextGroups.push(
          result.last ? { ...group, after: result.last.cursor } : group,
        );
      }
    }

    this.recordOperation("fetchManyGroupMessages");
    return {
      content: [],
      structuredContent: {
        messages: page.items,
        ...(nextGroups.length > 0
          ? { next: { groups: nextGroups, limit: input.limit } }
          : {}),
      },
    };
  }

  async subscribeManyGroupMessages(
    input: z.infer<typeof subscribeManyGroupMessagesInputSchema>,
    extra: ToolExtra,
  ) {
    const stream = getOpenStreamWriter(extra);
    const clientPubkey = extra._meta?.clientPubkey;
    const clientPubkeyLabel =
      typeof clientPubkey === "string" && clientPubkey.length > 0
        ? `${clientPubkey.slice(0, 12)}…`
        : undefined;
    const subscription = this.coordinator.subscribeManyGroupMessages({
      groups: input.groups.map((group) => ({
        groupId: group.gid,
        afterCursor: group.after,
      })),
      includeLive: input.include_live === true,
    });
    const originalAbort = stream.abort.bind(stream);
    let cleanedUp = false;
    let endLogged = false;

    this.logger.info(
      {
        type: "subscription_start",
        groupIds: input.groups.map((group) => group.gid),
        groupCount: input.groups.length,
        activeSubscriptions: this.coordinator.getActiveSubscriptionCount(),
        clientPubkey: clientPubkeyLabel,
      },
      "multi-group message subscription started",
    );

    const cleanupSubscriptions = (reason: string): void => {
      if (!cleanedUp) {
        cleanedUp = true;
        subscription.unsubscribe();
      }

      if (endLogged) {
        return;
      }

      endLogged = true;
      this.logger.info(
        {
          type: "subscription_end",
          groupIds: input.groups.map((group) => group.gid),
          groupCount: input.groups.length,
          reason,
          activeSubscriptions: this.coordinator.getActiveSubscriptionCount(),
          clientPubkey: clientPubkeyLabel,
        },
        "multi-group message subscription ended",
      );
    };

    stream.abort = async (reason?: string): Promise<void> => {
      cleanupSubscriptions(reason ?? "abort");
      try {
        await originalAbort(reason);
      } catch (error) {
        // Belt and suspenders for the SDK probe-timeout race: the transport
        // can evict the session before the writer's abort publishes its frame
        // ("No active session found"). The stream is dead either way.
        this.logger.warn(
          {
            error: error instanceof Error ? error.message : String(error),
            clientPubkey: clientPubkeyLabel,
          },
          "Open-stream abort failed after session teardown",
        );
      }
    };

    // ponytail: writer.signal (SDK 0.13.8+) fires on every termination incl.
    // dispose() (transport teardown), which the abort override above misses.
    // Idempotent; the override still wins for log reasons on abort paths.
    stream.signal.addEventListener(
      "abort",
      () => cleanupSubscriptions("client-disconnect"),
      { once: true },
    );

    try {
      await stream.start();

      for await (const record of subscription.messages) {
        if (!stream.isActive) {
          break;
        }

        // Cordn frames records; the SDK sizes and fragments transport events.
        const line =
          "live" in record
            ? encodeWireLiveMessage(record)
            : encodeWireMessage(record);
        await stream.write(`${line}\n`);
      }

      cleanupSubscriptions("complete");
      if (stream.isActive) {
        await stream.close();
      }
    } catch (error) {
      try {
        await stream.abort(
          error instanceof Error ? error.message : "Stream aborted",
        );
      } catch {
        // Ignore secondary abort cleanup failures.
      }
      throw error;
    } finally {
      stream.abort = originalAbort;
      cleanupSubscriptions("finally");
    }

    this.recordOperation("subscribeManyGroupMessages");

    return {
      content: [],
      structuredContent: {
        subscribed: true,
        groups: input.groups.map((group) => group.gid),
      },
    };
  }
}

export function registerCoordinatorMethods(
  server: McpServer,
  adapter: CoordinatorAdapter,
): void {
  const withRateLimit = <TInput, TOutput>(
    methodName: string,
    handler: (input: TInput, extra: ToolExtra) => TOutput | Promise<TOutput>,
  ) => {
    return (input: TInput, extra: ToolExtra) => {
      adapter.assertWithinRateLimit(extra, methodName);
      return handler(input, extra);
    };
  };

  server.registerTool(
    COORDINATOR_METHODS.publishKeyPackage,
    {
      description:
        "Publish an MLS key package for the injected caller identity.",
      inputSchema: publishKeyPackageInputSchema,
      outputSchema: publishKeyPackageOutputSchema,
    },
    withRateLimit(COORDINATOR_METHODS.publishKeyPackage, (input, extra) =>
      adapter.publishKeyPackage(input, extra),
    ),
  );

  server.registerTool(
    COORDINATOR_METHODS.listAvailableKeyPackages,
    {
      description:
        "List available MLS key packages. Pass search with hex pubkeys or npubs to return only those identities, and limit for a bounded page followed by next until absent; omitting limit returns the legacy complete list.",
      inputSchema: listAvailableKeyPackagesInputSchema,
      outputSchema: listAvailableKeyPackagesOutputSchema,
    },
    withRateLimit(
      COORDINATOR_METHODS.listAvailableKeyPackages,
      (input, extra) => {
        void extra;
        return adapter.listAvailableKeyPackages(input);
      },
    ),
  );

  server.registerTool(
    COORDINATOR_METHODS.removeKeyPackages,
    {
      description:
        "Remove published MLS key packages owned by the injected caller identity.",
      inputSchema: removeKeyPackagesInputSchema,
      outputSchema: removeKeyPackagesOutputSchema,
    },
    withRateLimit(COORDINATOR_METHODS.removeKeyPackages, (input, extra) =>
      adapter.removeKeyPackages(input, extra),
    ),
  );
  server.registerTool(
    COORDINATOR_METHODS.consumeKeyPackage,
    {
      description:
        "Consume the next published MLS key package by stable identity or exact key package ref.",
      inputSchema: consumeKeyPackageInputSchema,
      outputSchema: consumeKeyPackageOutputSchema,
    },
    withRateLimit(COORDINATOR_METHODS.consumeKeyPackage, (input, extra) => {
      void extra;
      return adapter.consumeKeyPackage(input);
    }),
  );

  server.registerTool(
    COORDINATOR_METHODS.fetchPendingWelcomes,
    {
      description:
        "Fetch pending welcomes for the caller after retiring consumed refs. Pass limit for a bounded page and follow next until absent; omitting limit returns the legacy complete queue.",
      inputSchema: fetchPendingWelcomesInputSchema,
      outputSchema: fetchPendingWelcomesOutputSchema,
    },
    withRateLimit(COORDINATOR_METHODS.fetchPendingWelcomes, (input, extra) =>
      adapter.fetchPendingWelcomes(input, extra),
    ),
  );

  server.registerTool(
    COORDINATOR_METHODS.storeWelcome,
    {
      description: "Store an MLS welcome for a target stable identity.",
      inputSchema: storeWelcomeInputSchema,
      outputSchema: storeWelcomeOutputSchema,
    },
    withRateLimit(COORDINATOR_METHODS.storeWelcome, (input, extra) => {
      void extra;
      return adapter.storeWelcome(input);
    }),
  );

  server.registerTool(
    COORDINATOR_METHODS.storeJoinRequest,
    {
      description:
        "Store a join request for a group from the injected caller identity.",
      inputSchema: storeJoinRequestInputSchema,
      outputSchema: storeJoinRequestOutputSchema,
    },
    withRateLimit(COORDINATOR_METHODS.storeJoinRequest, (input, extra) =>
      adapter.storeJoinRequest(input, extra),
    ),
  );

  server.registerTool(
    COORDINATOR_METHODS.fetchManyPendingJoinRequests,
    {
      description:
        "Fetch pending join requests after retiring consumed refs. Pass limit for a bounded multi-group page with independent group cursors; omitting limit returns the legacy complete result.",
      inputSchema: fetchManyPendingJoinRequestsInputSchema,
      outputSchema: fetchManyPendingJoinRequestsOutputSchema,
    },
    withRateLimit(
      COORDINATOR_METHODS.fetchManyPendingJoinRequests,
      (input, extra) => {
        void extra;
        return adapter.fetchManyPendingJoinRequests(input);
      },
    ),
  );

  server.registerTool(
    COORDINATOR_METHODS.postGroupMessage,
    {
      description:
        "Queue an MLS opaque group message for the injected caller identity.",
      inputSchema: postGroupMessageInputSchema,
      outputSchema: postGroupMessageOutputSchema,
    },
    withRateLimit(COORDINATOR_METHODS.postGroupMessage, (input) =>
      adapter.postGroupMessage(input),
    ),
  );

  server.registerTool(
    COORDINATOR_METHODS.postLiveGroupMessage,
    {
      description:
        "Send a transient live signal (presence, typing, call presence) to a group's open msg_sub_many streams that set include_live. Never stored or replayed; best-effort.",
      inputSchema: postLiveGroupMessageInputSchema,
      outputSchema: postLiveGroupMessageOutputSchema,
    },
    withRateLimit(COORDINATOR_METHODS.postLiveGroupMessage, (input) =>
      adapter.postLiveGroupMessage(input),
    ),
  );

  server.registerTool(
    COORDINATOR_METHODS.postLiveGroupMessages,
    {
      description:
        "Send several transient live signals in one call (at most 500 items; 1 MiB combined decoded payload). Validated all-or-nothing; never stored or replayed; best-effort. Counts as one request against rate limits.",
      inputSchema: postLiveGroupMessagesInputSchema,
      outputSchema: postLiveGroupMessagesOutputSchema,
    },
    withRateLimit(COORDINATOR_METHODS.postLiveGroupMessages, (input) =>
      adapter.postLiveGroupMessages(input),
    ),
  );

  server.registerTool(
    COORDINATOR_METHODS.fetchManyGroupMessages,
    {
      description:
        "Fetch queued MLS group messages with independent cursors. Pass limit for a bounded multi-group page and follow next until absent; omitting limit returns the legacy complete result.",
      inputSchema: fetchManyGroupMessagesInputSchema,
      outputSchema: fetchManyGroupMessagesOutputSchema,
    },
    withRateLimit(
      COORDINATOR_METHODS.fetchManyGroupMessages,
      (input, extra) => {
        void extra;
        return adapter.fetchManyGroupMessages(input);
      },
    ),
  );

  server.registerTool(
    COORDINATOR_METHODS.subscribeManyGroupMessages,
    {
      description:
        "Replay and stream newline-delimited MLS group-message records with independent cursors; CEP-41 chunks may split or coalesce records. Set include_live to also receive live-signal frames ({live:true,gid,msg_64,at}) once caught up.",
      inputSchema: subscribeManyGroupMessagesInputSchema,
      outputSchema: subscribeManyGroupMessagesOutputSchema,
    },
    withRateLimit(
      COORDINATOR_METHODS.subscribeManyGroupMessages,
      (input, extra) => adapter.subscribeManyGroupMessages(input, extra),
    ),
  );
}
