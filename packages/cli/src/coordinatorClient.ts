import { Client } from "@contextvm/mcp-sdk/client";
import type { CallToolResult } from "@contextvm/mcp-sdk/types.js";
import {
  callToolStream,
  NostrClientTransport,
  type NostrTransportOptions,
  PrivateKeySigner,
  ApplesauceRelayPool,
  EncryptionMode,
  GiftWrapMode,
} from "@contextvm/sdk";
import type { ZodType } from "zod";
import {
  type ConsumeKeyPackageInput,
  consumeKeyPackageOutputSchema,
  COORDINATOR_METHODS,
  type FetchManyGroupMessagesInput,
  type FetchManyPendingJoinRequestsInput,
  fetchManyGroupMessagesOutputSchema,
  fetchManyPendingJoinRequestsOutputSchema,
  fetchPendingWelcomesOutputSchema,
  listAvailableKeyPackagesOutputSchema,
  normalizePubkeyReference,
  type LiveGroupMessage,
  type PostGroupMessageInput,
  postGroupMessageOutputSchema,
  type PostLiveGroupMessageInput,
  postLiveGroupMessageOutputSchema,
  type PostLiveGroupMessagesInput,
  postLiveGroupMessagesOutputSchema,
  type PublishKeyPackageInput,
  publishKeyPackageOutputSchema,
  storeJoinRequestOutputSchema,
  storeWelcomeOutputSchema,
  subscribeManyGroupMessagesOutputSchema,
  type ConsumeKeyPackageOutput,
  type FetchManyGroupMessagesOutput,
  type FetchManyPendingJoinRequestsOutput,
  type FetchPendingWelcomesInput,
  type FetchPendingWelcomesOutput,
  type GroupMessage,
  type ListAvailableKeyPackagesInput,
  type ListAvailableKeyPackagesOutput,
  type PostGroupMessageOutput,
  type PostLiveGroupMessageOutput,
  type PostLiveGroupMessagesOutput,
  type PublishKeyPackageOutput,
  type RemoveKeyPackagesInput,
  type RemoveKeyPackagesOutput,
  type StoreJoinRequestInput,
  type StoreJoinRequestOutput,
  type SubscribeManyGroupMessagesInput,
  type SubscribeManyGroupMessagesOutput,
  type StoreWelcomeInput,
  type StoreWelcomeOutput,
  groupMessageSchema,
  liveGroupMessageSchema,
  removeKeyPackagesOutputSchema,
} from "@cordn/core";

import { DEFAULT_RELAY_URLS } from "./defaults.ts";

export type coordinatorClient = {
  PublishKeyPackage: (
    input: PublishKeyPackageInput,
  ) => Promise<PublishKeyPackageOutput>;
  ListAvailableKeyPackages: (
    args: ListAvailableKeyPackagesInput,
  ) => Promise<ListAvailableKeyPackagesOutput>;
  ConsumeKeyPackage: (
    input: ConsumeKeyPackageInput,
  ) => Promise<ConsumeKeyPackageOutput>;
  RemoveKeyPackages: (
    input: RemoveKeyPackagesInput,
  ) => Promise<RemoveKeyPackagesOutput>;
  FetchPendingWelcomes: (
    args: FetchPendingWelcomesInput,
  ) => Promise<FetchPendingWelcomesOutput>;
  StoreWelcome: (input: StoreWelcomeInput) => Promise<StoreWelcomeOutput>;
  StoreJoinRequest: (
    input: StoreJoinRequestInput,
  ) => Promise<StoreJoinRequestOutput>;
  FetchManyPendingJoinRequests: (
    input: FetchManyPendingJoinRequestsInput,
  ) => Promise<FetchManyPendingJoinRequestsOutput>;
  PostGroupMessage: (
    input: PostGroupMessageInput,
  ) => Promise<PostGroupMessageOutput>;
  PostLiveGroupMessage: (
    input: PostLiveGroupMessageInput,
  ) => Promise<PostLiveGroupMessageOutput>;
  PostLiveGroupMessages: (
    input: PostLiveGroupMessagesInput,
  ) => Promise<PostLiveGroupMessagesOutput>;
  FetchManyGroupMessages: (
    input: FetchManyGroupMessagesInput,
  ) => Promise<FetchManyGroupMessagesOutput>;
  SubscribeManyGroupMessages: (
    input: SubscribeManyGroupMessagesInput,
  ) => Promise<{
    stream: AsyncIterable<GroupMessage | LiveGroupMessage>;
    result: Promise<SubscribeManyGroupMessagesOutput>;
    abort: (reason?: string) => Promise<void>;
  }>;
};

/**
 * How coordinator requests travel on the relays.
 *
 * - `disabled` (default): plaintext ContextVM events. The method, group id,
 *   cursors and timing are public to relay readers (MLS payloads stay
 *   end-to-end encrypted). Since `@contextvm/sdk` 0.14.2 requests are
 *   de-duplicated by event id in this mode too, so a request carried by
 *   N relays still reaches the coordinator once.
 * - `required`: NIP-59 gift wraps of the ephemeral kind, so relays do not
 *   store them (the plaintext kind is ephemeral too). The coordinator answers
 *   in kind; the stock server accepts both modes.
 */
export type TransportEncryption = "disabled" | "required";

export const TRANSPORT_ENCRYPTION_MODES: readonly TransportEncryption[] = [
  "disabled",
  "required",
];

function transportEncryptionOptions(
  mode: TransportEncryption,
): Pick<NostrTransportOptions, "encryptionMode" | "giftWrapMode"> {
  return mode === "required"
    ? {
        encryptionMode: EncryptionMode.REQUIRED,
        giftWrapMode: GiftWrapMode.EPHEMERAL,
      }
    : { encryptionMode: EncryptionMode.DISABLED };
}

const OPEN_STREAM_MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
const OPEN_STREAM_MAX_BUFFERED_CHUNKS = 256;
// Local copies so a packed CLI keeps working against an older published
// @cordn/core. bounds.test.ts keeps them inside the contract caps.
/** @internal */ export const DEFAULT_COORDINATOR_PAGE_LIMIT = 500;
/** @internal */ export const COORDINATOR_ACK_BATCH_SIZE = 500;

function chunk<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let offset = 0; offset < values.length; offset += size) {
    chunks.push(values.slice(offset, offset + size));
  }
  return chunks;
}

function parseWireGroupMessage(value: string): GroupMessage {
  return groupMessageSchema.parse(JSON.parse(value));
}

function parseWireStreamRecord(value: string): GroupMessage | LiveGroupMessage {
  const parsed: unknown = JSON.parse(value);
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "live" in parsed &&
    parsed.live === true
  ) {
    return liveGroupMessageSchema.parse(parsed);
  }
  return groupMessageSchema.parse(parsed);
}

async function* decodeStreamRecords<T>(
  chunks: AsyncIterable<{ value: string }>,
  parse: (value: string) => T,
): AsyncGenerator<T> {
  let buffer = "";

  for await (const chunk of chunks) {
    buffer += chunk.value;

    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const record = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      if (record.length > 0) yield parse(record);
      newlineIndex = buffer.indexOf("\n");
    }

    if (buffer.trim().length === 0) continue;
    try {
      const record = parse(buffer);
      yield record;
      buffer = "";
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }

  if (buffer.trim().length > 0) yield parse(buffer);
}

/** @internal Accepts legacy one-record chunks and newline-delimited fragments. */
export async function* decodeGroupMessageStream(
  chunks: AsyncIterable<{ value: string }>,
): AsyncGenerator<GroupMessage> {
  yield* decodeStreamRecords(chunks, parseWireGroupMessage);
}

/** @internal Like {@link decodeGroupMessageStream}, also yielding live frames. */
export async function* decodeGroupStream(
  chunks: AsyncIterable<{ value: string }>,
): AsyncGenerator<GroupMessage | LiveGroupMessage> {
  yield* decodeStreamRecords(chunks, parseWireStreamRecord);
}

export class cordnClient implements coordinatorClient {
  static readonly DEFAULT_RELAYS = [...DEFAULT_RELAY_URLS];
  private readonly stableClient: Client;
  private readonly stableTransport: NostrClientTransport;
  private readonly stableConnected: Promise<void>;
  private readonly ephemeralClient: Client;
  private readonly ephemeralTransport: NostrClientTransport;
  private readonly ephemeralConnected: Promise<void>;

  constructor(
    options: Partial<NostrTransportOptions> & {
      privateKey?: string;
      ephemeralPrivateKey?: string;
      relays?: string[];
      transportEncryption?: TransportEncryption;
    } = {},
  ) {
    this.stableClient = new Client({
      name: "CvmMlsDeliveryServiceClient",
      version: "1.0.0",
    });
    this.ephemeralClient = new Client({
      name: "CvmMlsDeliveryServiceClientEphemeral",
      version: "1.0.0",
    });

    // Private key precedence: constructor options > config file
    const resolvedPrivateKey = options.privateKey || "";
    const resolvedEphemeralPrivateKey = options.ephemeralPrivateKey;

    // Use options.relays if provided, otherwise use class DEFAULT_RELAYS
    const relays = options.relays || cordnClient.DEFAULT_RELAYS;
    // Use options.relayHandler if provided, otherwise create from relays
    const relayHandler =
      options.relayHandler || new ApplesauceRelayPool(relays);
    const serverPubkey = options.serverPubkey;
    if (!serverPubkey) {
      throw new Error(
        "Missing coordinator server pubkey. Pass serverPubkey explicitly or configure the CLI entrypoint to provide one.",
      );
    }
    const {
      privateKey: _,
      ephemeralPrivateKey: ____,
      serverPubkey: __,
      relays: ___,
      relayHandler: _____,
      signer: providedSigner,
      transportEncryption = "disabled",
      ...rest
    } = options;
    // Explicit encryptionMode/giftWrapMode in `rest` still win (spread last).
    const transport = transportEncryptionOptions(transportEncryption);

    this.stableTransport = new NostrClientTransport({
      serverPubkey,
      signer: providedSigner || new PrivateKeySigner(resolvedPrivateKey),
      relayHandler,
      isStateless: true,
      logLevel: "silent",
      ...transport,
      openStream: {
        enabled: true,
        policy: {
          maxBufferedChunksPerStream: OPEN_STREAM_MAX_BUFFERED_CHUNKS,
          maxBufferedBytesPerStream: OPEN_STREAM_MAX_BUFFERED_BYTES,
        },
      },
      oversizedTransfer: {
        enabled: true,
      },
      ...rest,
    });

    this.ephemeralTransport = new NostrClientTransport({
      serverPubkey,
      signer: resolvedEphemeralPrivateKey
        ? new PrivateKeySigner(resolvedEphemeralPrivateKey)
        : new PrivateKeySigner(),
      relayHandler,
      isStateless: true,
      logLevel: "silent",
      ...transport,
      openStream: {
        enabled: true,
        policy: {
          maxBufferedChunksPerStream: OPEN_STREAM_MAX_BUFFERED_CHUNKS,
          maxBufferedBytesPerStream: OPEN_STREAM_MAX_BUFFERED_BYTES,
        },
      },
      oversizedTransfer: {
        enabled: true,
      },
      ...rest,
    });

    // Auto-connect in constructor
    this.stableConnected = this.stableClient
      .connect(this.stableTransport)
      .catch((error) => {
        console.error(`Failed to connect stable client to server: ${error}`);
        throw error;
      });
    this.ephemeralConnected = this.ephemeralClient
      .connect(this.ephemeralTransport)
      .catch((error) => {
        console.error(`Failed to connect ephemeral client to server: ${error}`);
        throw error;
      });
  }

  async disconnect(): Promise<void> {
    await Promise.all([
      this.stableConnected.catch(() => undefined),
      this.ephemeralConnected.catch(() => undefined),
    ]);
    await Promise.all([
      this.stableTransport.close().catch(() => undefined),
      this.ephemeralTransport.close().catch(() => undefined),
    ]);
  }

  private async call<T = unknown>(
    transportKind: "stable" | "ephemeral",
    name: string,
    args: Record<string, unknown>,
    schema?: ZodType<T>,
  ): Promise<T> {
    const client =
      transportKind === "stable" ? this.stableClient : this.ephemeralClient;
    const connected =
      transportKind === "stable"
        ? this.stableConnected
        : this.ephemeralConnected;

    await connected;
    // Attach a progress callback so the request carries a progress token. This
    // is required for CEP-22 oversized transfer to engage when a response (e.g.
    // a large bounded catch-up payload) exceeds the ~48KB published-event
    // threshold. `resetTimeoutOnProgress` keeps the request alive while chunked
    // transfer frames are in flight.
    const result = await client.callTool(
      {
        name,
        arguments: { ...args },
      },
      undefined,
      {
        onprogress: () => undefined,
        resetTimeoutOnProgress: true,
      },
    );
    return schema
      ? schema.parse(result.structuredContent)
      : (result.structuredContent as T);
  }

  private async collectPages<
    TInput extends { limit?: number },
    TResult extends { next?: TInput },
    TItem,
  >(
    input: TInput,
    invoke: (input: TInput) => Promise<TResult>,
    select: (result: TResult) => TItem[],
    methodName: string,
  ): Promise<TItem[]> {
    const items: TItem[] = [];
    const seen = new Set<string>();
    let pageInput: TInput = {
      ...input,
      limit: input.limit ?? DEFAULT_COORDINATOR_PAGE_LIMIT,
    };

    while (true) {
      const requestKey = JSON.stringify(pageInput);
      if (seen.has(requestKey)) {
        throw new Error(
          `Coordinator returned a repeating ${methodName} continuation`,
        );
      }
      seen.add(requestKey);
      const result = await invoke(pageInput);
      items.push(...select(result));
      if (!result.next) return items;
      pageInput = result.next;
    }
  }

  async PublishKeyPackage(
    input: PublishKeyPackageInput,
  ): Promise<PublishKeyPackageOutput> {
    return this.call(
      "stable",
      COORDINATOR_METHODS.publishKeyPackage,
      input,
      publishKeyPackageOutputSchema,
    );
  }

  async ConsumeKeyPackage(
    input: ConsumeKeyPackageInput,
  ): Promise<ConsumeKeyPackageOutput> {
    return this.call(
      "ephemeral",
      COORDINATOR_METHODS.consumeKeyPackage,
      input,
      consumeKeyPackageOutputSchema,
    );
  }

  async RemoveKeyPackages(
    input: RemoveKeyPackagesInput,
  ): Promise<RemoveKeyPackagesOutput> {
    return this.call(
      "stable",
      COORDINATOR_METHODS.removeKeyPackages,
      input,
      removeKeyPackagesOutputSchema,
    );
  }

  async ListAvailableKeyPackages(
    args: ListAvailableKeyPackagesInput = {},
  ): Promise<ListAvailableKeyPackagesOutput> {
    const keyPackages = await this.collectPages(
      args,
      (input) =>
        this.call(
          "ephemeral",
          COORDINATOR_METHODS.listAvailableKeyPackages,
          input,
          listAvailableKeyPackagesOutputSchema,
        ),
      (result) => result.keyPackages,
      "kp_list",
    );

    if (args.search === undefined) {
      return { keyPackages };
    }

    // A coordinator that predates `search` strips the unknown field and
    // returns every identity, so filter locally as well.
    const wanted = new Set(
      args.search.map((value) => normalizePubkeyReference(value)),
    );
    return { keyPackages: keyPackages.filter((entry) => wanted.has(entry.pk)) };
  }

  async FetchPendingWelcomes(
    args: FetchPendingWelcomesInput,
  ): Promise<FetchPendingWelcomesOutput> {
    const ackBatches = chunk(args.consumed ?? [], COORDINATOR_ACK_BATCH_SIZE);
    for (const consumed of ackBatches.slice(0, -1)) {
      await this.call(
        "stable",
        COORDINATOR_METHODS.fetchPendingWelcomes,
        { consumed, limit: 1 },
        fetchPendingWelcomesOutputSchema,
      );
    }
    const consumed = ackBatches.at(-1);
    const { consumed: _consumed, ...readArgs } = args;
    return {
      welcomes: await this.collectPages(
        consumed ? { ...readArgs, consumed } : readArgs,
        (input) =>
          this.call(
            "stable",
            COORDINATOR_METHODS.fetchPendingWelcomes,
            input,
            fetchPendingWelcomesOutputSchema,
          ),
        (result) => result.welcomes,
        "welcome_take",
      ),
    };
  }

  async StoreWelcome(input: StoreWelcomeInput): Promise<StoreWelcomeOutput> {
    return this.call(
      "ephemeral",
      COORDINATOR_METHODS.storeWelcome,
      input,
      storeWelcomeOutputSchema,
    );
  }

  async StoreJoinRequest(
    input: StoreJoinRequestInput,
  ): Promise<StoreJoinRequestOutput> {
    return this.call(
      "stable",
      COORDINATOR_METHODS.storeJoinRequest,
      input,
      storeJoinRequestOutputSchema,
    );
  }

  async FetchManyPendingJoinRequests(
    input: FetchManyPendingJoinRequestsInput,
  ): Promise<FetchManyPendingJoinRequestsOutput> {
    const ackBatches = chunk(input.consumed ?? [], COORDINATOR_ACK_BATCH_SIZE);
    for (const consumed of ackBatches.slice(0, -1)) {
      await this.call(
        "ephemeral",
        COORDINATOR_METHODS.fetchManyPendingJoinRequests,
        {
          groups: input.groups.map((group) => ({ gid: group.gid })),
          consumed,
          limit: 1,
        },
        fetchManyPendingJoinRequestsOutputSchema,
      );
    }
    const consumed = ackBatches.at(-1);
    const { consumed: _consumed, ...readInput } = input;
    return {
      requests: await this.collectPages(
        consumed ? { ...readInput, consumed } : readInput,
        (pageInput) =>
          this.call(
            "ephemeral",
            COORDINATOR_METHODS.fetchManyPendingJoinRequests,
            pageInput,
            fetchManyPendingJoinRequestsOutputSchema,
          ),
        (result) => result.requests,
        "join_request_take_many",
      ),
    };
  }

  async PostGroupMessage(
    input: PostGroupMessageInput,
  ): Promise<PostGroupMessageOutput> {
    return this.call(
      "ephemeral",
      COORDINATOR_METHODS.postGroupMessage,
      input,
      postGroupMessageOutputSchema,
    );
  }

  async PostLiveGroupMessage(
    input: PostLiveGroupMessageInput,
  ): Promise<PostLiveGroupMessageOutput> {
    return this.call(
      "ephemeral",
      COORDINATOR_METHODS.postLiveGroupMessage,
      input,
      postLiveGroupMessageOutputSchema,
    );
  }

  async PostLiveGroupMessages(
    input: PostLiveGroupMessagesInput,
  ): Promise<PostLiveGroupMessagesOutput> {
    return this.call(
      "ephemeral",
      COORDINATOR_METHODS.postLiveGroupMessages,
      input,
      postLiveGroupMessagesOutputSchema,
    );
  }

  async FetchManyGroupMessages(
    input: FetchManyGroupMessagesInput,
  ): Promise<FetchManyGroupMessagesOutput> {
    return {
      messages: await this.collectPages(
        input,
        (pageInput) =>
          this.call(
            "ephemeral",
            COORDINATOR_METHODS.fetchManyGroupMessages,
            pageInput,
            fetchManyGroupMessagesOutputSchema,
          ),
        (result) => result.messages,
        "msg_fetch_many",
      ),
    };
  }

  async SubscribeManyGroupMessages(
    input: SubscribeManyGroupMessagesInput,
  ): Promise<{
    stream: AsyncIterable<GroupMessage | LiveGroupMessage>;
    result: Promise<SubscribeManyGroupMessagesOutput>;
    abort: (reason?: string) => Promise<void>;
  }> {
    return this.subscribe(
      COORDINATOR_METHODS.subscribeManyGroupMessages,
      input,
      subscribeManyGroupMessagesOutputSchema,
    );
  }

  private async subscribe<TOutput>(
    name: string,
    input: object,
    schema: ZodType<TOutput>,
  ): Promise<{
    stream: AsyncIterable<GroupMessage | LiveGroupMessage>;
    result: Promise<TOutput>;
    abort: (reason?: string) => Promise<void>;
  }> {
    await this.ephemeralConnected;

    const call = await callToolStream<CallToolResult>({
      client: this.ephemeralClient,
      transport: this.ephemeralTransport,
      name,
      arguments: { ...input },
    });
    void call.stream.closed.catch(() => undefined);

    const stream: AsyncIterable<GroupMessage | LiveGroupMessage> = {
      async *[Symbol.asyncIterator]() {
        yield* decodeGroupStream(call.stream);
      },
    };

    return {
      stream,
      result: call.result.then((result) =>
        schema.parse(result.structuredContent),
      ),
      abort: async (reason?: string) => {
        try {
          await call.abort(reason);
        } catch {
          return;
        }
      },
    };
  }
}
