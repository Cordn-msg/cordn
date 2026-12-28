import { z } from "zod";

export const nostrEventSchema = z.object({
  id: z.string().min(1),
  pubkey: z.string().min(1),
  created_at: z.number(),
  kind: z.number(),
  tags: z.array(z.array(z.string())),
  content: z.string(),
  sig: z.string().min(1),
});

export const COORDINATOR_METHODS = {
  publishKeyPackage: "kp_publish",
  listAvailableKeyPackages: "kp_list",
  consumeKeyPackage: "kp_take",
  removeKeyPackages: "kp_remove",
  fetchPendingWelcomes: "welcome_take",
  storeWelcome: "welcome_store",
  storeJoinRequest: "join_request_store",
  fetchManyPendingJoinRequests: "join_request_take_many",
  postGroupMessage: "msg_post",
  postLiveGroupMessage: "msg_post_live",
  postLiveGroupMessages: "msg_post_live_many",
  fetchManyGroupMessages: "msg_fetch_many",
  subscribeManyGroupMessages: "msg_sub_many",
} as const;

export const emptyInputSchema = z.object({});

export const MAX_COORDINATOR_PAGE_LIMIT = 500;
export const MAX_COORDINATOR_GROUPS_PER_REQUEST = 500;
export const MAX_COORDINATOR_ACKS_PER_REQUEST = 500;
export const MAX_COORDINATOR_REMOVAL_REFS_PER_REQUEST = 500;
export const MAX_COORDINATOR_MLS_PAYLOAD_BYTES = 1024 * 1024;
export const MAX_COORDINATOR_LIVE_BATCH_SIGNALS = 500;
export const MAX_COORDINATOR_LIVE_BATCH_BYTES =
  MAX_COORDINATOR_MLS_PAYLOAD_BYTES;
export const MAX_COORDINATOR_KEY_PACKAGE_BYTES = 64 * 1024;
export const MAX_COORDINATOR_IDENTIFIER_CHARS = 256;
export const MAX_COORDINATOR_SEARCH_PUBKEYS_PER_REQUEST = 500;

const pageLimitSchema = z
  .number()
  .int()
  .positive()
  .max(MAX_COORDINATOR_PAGE_LIMIT);
const identifierSchema = z
  .string()
  .min(1)
  .max(MAX_COORDINATOR_IDENTIFIER_CHARS);
const searchPubkeysSchema = z
  .array(identifierSchema)
  .min(1)
  .max(MAX_COORDINATOR_SEARCH_PUBKEYS_PER_REQUEST);
const cursorSchema = z.string().min(1).max(64);
const maxBase64Chars = (bytes: number) => Math.ceil(bytes / 3) * 4;
const boundedBase64Schema = (bytes: number) =>
  z.string().min(1).max(maxBase64Chars(bytes));
const hasUniqueGroups = (groups: readonly { gid: string }[]) =>
  new Set(groups.map((group) => group.gid)).size === groups.length;

export const publishKeyPackageInputSchema = z.object({
  kp_ref: identifierSchema,
  kp_64: boundedBase64Schema(MAX_COORDINATOR_KEY_PACKAGE_BYTES),
});

export const publishKeyPackageOutputSchema = z.object({
  kp_ref: z.string(),
  last_resort: z.boolean(),
  at: z.number(),
});

export const consumeKeyPackageInputSchema = z.object({
  id: identifierSchema,
});

export const consumedKeyPackageSchema = z.object({
  pk: z.string(),
  kp_ref: z.string(),
  last_resort: z.boolean(),
  at: z.number(),
  event: nostrEventSchema,
});

export const consumeKeyPackageOutputSchema = z.object({
  keyPackage: consumedKeyPackageSchema.nullable(),
});

export const availableKeyPackageSchema = z.object({
  pk: z.string(),
  kp_ref: z.string(),
  last_resort: z.boolean(),
  at: z.number(),
});

export const removeKeyPackagesInputSchema = z.object({
  kp_refs: z
    .array(identifierSchema)
    .min(1)
    .max(MAX_COORDINATOR_REMOVAL_REFS_PER_REQUEST),
});

export const removeKeyPackagesOutputSchema = z.object({
  kp_refs: z.array(z.string()),
});

export const listAvailableKeyPackagesInputSchema = z
  .object({
    search: searchPubkeysSchema.optional(),
    cursor: cursorSchema.optional(),
    limit: pageLimitSchema.optional(),
  })
  .refine((input) => input.limit !== undefined || input.cursor === undefined, {
    message: "cursor requires limit",
  });

export const listAvailableKeyPackagesOutputSchema = z.object({
  keyPackages: z.array(availableKeyPackageSchema),
  next: z
    .object({
      search: searchPubkeysSchema.optional(),
      cursor: cursorSchema,
      limit: pageLimitSchema,
    })
    .optional(),
});

export const pendingWelcomeSchema = z.object({
  kp_ref: z.string(),
  welcome_64: z.string(),
  at: z.number(),
  after: z.number().int().positive().optional(),
});

export const consumedWelcomeRefSchema = z.object({
  kp_ref: identifierSchema,
  at: z.number().int(),
});

export const consumedJoinRequestRefSchema = z.object({
  pk: identifierSchema,
  at: z.number().int(),
});

export const consumedJoinRequestWithGroupRefSchema =
  consumedJoinRequestRefSchema.extend({
    gid: identifierSchema,
  });

export const fetchPendingWelcomesInputSchema = z
  .object({
    consumed: z
      .array(consumedWelcomeRefSchema)
      .max(MAX_COORDINATOR_ACKS_PER_REQUEST)
      .optional(),
    cursor: cursorSchema.optional(),
    limit: pageLimitSchema.optional(),
  })
  .refine((input) => input.limit !== undefined || input.cursor === undefined, {
    message: "cursor requires limit",
  })
  .refine(
    (input) => input.cursor === undefined || input.consumed === undefined,
    {
      message: "consumed requires the first page",
    },
  );

export const fetchPendingWelcomesOutputSchema = z.object({
  welcomes: z.array(pendingWelcomeSchema),
  next: z.object({ cursor: cursorSchema, limit: pageLimitSchema }).optional(),
});

export const storeWelcomeInputSchema = z.object({
  target_pk: identifierSchema,
  kp_ref: identifierSchema,
  welcome_64: boundedBase64Schema(MAX_COORDINATOR_MLS_PAYLOAD_BYTES),
  after: z.number().int().positive().optional(),
});

export const storeWelcomeOutputSchema = z.object({
  at: z.number(),
});

export const storeJoinRequestInputSchema = z.object({
  gid: identifierSchema,
  kp_ref: identifierSchema,
});

export const storeJoinRequestOutputSchema = z.object({
  at: z.number(),
});

export const joinRequestSchema = z.object({
  pk: z.string(),
  kp_ref: z.string(),
  at: z.number(),
});

export const fetchManyPendingJoinRequestsGroupInputSchema = z.object({
  gid: identifierSchema,
  cursor: cursorSchema.optional(),
});

const fetchManyPendingJoinRequestsGroupsSchema = z
  .array(fetchManyPendingJoinRequestsGroupInputSchema)
  .min(1)
  .max(MAX_COORDINATOR_GROUPS_PER_REQUEST)
  .refine(hasUniqueGroups, { message: "Duplicate group id" });

export const fetchManyPendingJoinRequestsInputSchema = z
  .object({
    groups: fetchManyPendingJoinRequestsGroupsSchema,
    consumed: z
      .array(consumedJoinRequestWithGroupRefSchema)
      .max(MAX_COORDINATOR_ACKS_PER_REQUEST)
      .optional(),
    limit: pageLimitSchema.optional(),
  })
  .refine(
    (input) =>
      input.limit !== undefined ||
      input.groups.every((group) => group.cursor === undefined),
    { message: "cursor requires limit" },
  )
  .refine(
    (input) =>
      input.consumed === undefined ||
      input.groups.every((group) => group.cursor === undefined),
    { message: "consumed requires the first page" },
  );

export const joinRequestWithGroupSchema = joinRequestSchema.extend({
  gid: z.string(),
});

export const fetchManyPendingJoinRequestsOutputSchema = z.object({
  requests: z.array(joinRequestWithGroupSchema),
  next: z
    .object({
      groups: fetchManyPendingJoinRequestsGroupsSchema,
      limit: pageLimitSchema,
    })
    .optional(),
});

export const postGroupMessageInputSchema = z.object({
  msg_64: boundedBase64Schema(MAX_COORDINATOR_MLS_PAYLOAD_BYTES),
  gid: identifierSchema,
});

export const postGroupMessageOutputSchema = z.object({
  cursor: z.number(),
  gid: z.string(),
  at: z.number(),
});

export const postLiveGroupMessageInputSchema = postGroupMessageInputSchema;

export const postLiveGroupMessageOutputSchema = z.object({
  gid: z.string(),
  at: z.number(),
});

export const postLiveGroupMessagesInputSchema = z
  .object({
    signals: z
      .array(postLiveGroupMessageInputSchema)
      .min(1)
      .max(MAX_COORDINATOR_LIVE_BATCH_SIGNALS),
  })
  // Coarse pre-decode bound. Per-item base64 padding adds up to 4 chars each
  // over the single-payload bound; the adapter enforces the exact decoded cap.
  .refine(
    (input) =>
      input.signals.reduce(
        (total, signal) => total + signal.msg_64.length,
        0,
      ) <=
      maxBase64Chars(MAX_COORDINATOR_LIVE_BATCH_BYTES) +
        4 * MAX_COORDINATOR_LIVE_BATCH_SIGNALS,
    { message: "Batch payload too large" },
  );

export const postLiveGroupMessagesOutputSchema = z.object({
  signals: z.array(postLiveGroupMessageOutputSchema),
});

export const liveGroupMessageSchema = z.object({
  live: z.literal(true),
  gid: z.string(),
  msg_64: z.string(),
  at: z.number(),
});

export const fetchGroupMessagesInputSchema = z.object({
  gid: identifierSchema,
  after: z.number().int().positive().optional(),
});

export const groupMessageSchema = z.object({
  cursor: z.number(),
  gid: z.string(),
  msg_64: z.string(),
  at: z.number(),
});

export const fetchGroupMessagesOutputSchema = z.object({
  messages: z.array(groupMessageSchema),
});

const fetchGroupMessagesPageInputSchema = fetchGroupMessagesInputSchema.extend({
  /** Exclusive upper cursor captured by the first page of a bounded read. */
  before: z.number().int().positive().optional(),
});

export const fetchManyGroupMessagesInputSchema = z
  .object({
    groups: z
      .array(fetchGroupMessagesPageInputSchema)
      .min(1)
      .max(MAX_COORDINATOR_GROUPS_PER_REQUEST)
      .refine(hasUniqueGroups, { message: "Duplicate group id" }),
    limit: pageLimitSchema.optional(),
  })
  .refine(
    (input) =>
      input.limit !== undefined ||
      input.groups.every((group) => group.before === undefined),
    { message: "before requires limit" },
  );

export const fetchManyGroupMessagesOutputSchema =
  fetchGroupMessagesOutputSchema.extend({
    next: fetchManyGroupMessagesInputSchema.optional(),
  });

export const subscribeManyGroupMessagesInputSchema = z.object({
  groups: z
    .array(fetchGroupMessagesInputSchema)
    .min(1)
    .max(MAX_COORDINATOR_GROUPS_PER_REQUEST)
    .refine(hasUniqueGroups, { message: "Duplicate group id" }),
  include_live: z.boolean().optional(),
});

export const subscribeManyGroupMessagesOutputSchema = z.object({
  subscribed: z.literal(true),
  groups: z.array(z.string()),
});

export type PublishKeyPackageInput = z.infer<
  typeof publishKeyPackageInputSchema
>;
export type PublishKeyPackageOutput = z.infer<
  typeof publishKeyPackageOutputSchema
>;
export type ConsumeKeyPackageInput = z.infer<
  typeof consumeKeyPackageInputSchema
>;
export type ConsumeKeyPackageOutput = z.infer<
  typeof consumeKeyPackageOutputSchema
>;
export type ListAvailableKeyPackagesInput = z.infer<
  typeof listAvailableKeyPackagesInputSchema
>;
export type ListAvailableKeyPackagesOutput = z.infer<
  typeof listAvailableKeyPackagesOutputSchema
>;
export type RemoveKeyPackagesInput = z.infer<
  typeof removeKeyPackagesInputSchema
>;
export type RemoveKeyPackagesOutput = z.infer<
  typeof removeKeyPackagesOutputSchema
>;
export type FetchPendingWelcomesInput = z.infer<
  typeof fetchPendingWelcomesInputSchema
>;
export type FetchPendingWelcomesOutput = z.infer<
  typeof fetchPendingWelcomesOutputSchema
>;
export type StoreWelcomeInput = z.infer<typeof storeWelcomeInputSchema>;
export type StoreWelcomeOutput = z.infer<typeof storeWelcomeOutputSchema>;
export type StoreJoinRequestInput = z.infer<typeof storeJoinRequestInputSchema>;
export type StoreJoinRequestOutput = z.infer<
  typeof storeJoinRequestOutputSchema
>;
export type JoinRequest = z.infer<typeof joinRequestSchema>;
export type JoinRequestWithGroup = z.infer<typeof joinRequestWithGroupSchema>;
export type FetchManyPendingJoinRequestsInput = z.infer<
  typeof fetchManyPendingJoinRequestsInputSchema
>;
export type FetchManyPendingJoinRequestsOutput = z.infer<
  typeof fetchManyPendingJoinRequestsOutputSchema
>;
export type PostGroupMessageInput = z.infer<typeof postGroupMessageInputSchema>;
export type PostGroupMessageOutput = z.infer<
  typeof postGroupMessageOutputSchema
>;
export type PostLiveGroupMessageInput = z.infer<
  typeof postLiveGroupMessageInputSchema
>;
export type PostLiveGroupMessageOutput = z.infer<
  typeof postLiveGroupMessageOutputSchema
>;
export type PostLiveGroupMessagesInput = z.infer<
  typeof postLiveGroupMessagesInputSchema
>;
export type PostLiveGroupMessagesOutput = z.infer<
  typeof postLiveGroupMessagesOutputSchema
>;
export type LiveGroupMessage = z.infer<typeof liveGroupMessageSchema>;
export type FetchGroupMessagesInput = z.infer<
  typeof fetchGroupMessagesInputSchema
>;
export type FetchGroupMessagesOutput = z.infer<
  typeof fetchGroupMessagesOutputSchema
>;
export type FetchManyGroupMessagesInput = z.infer<
  typeof fetchManyGroupMessagesInputSchema
>;
export type FetchManyGroupMessagesOutput = z.infer<
  typeof fetchManyGroupMessagesOutputSchema
>;
export type SubscribeManyGroupMessagesInput = z.infer<
  typeof subscribeManyGroupMessagesInputSchema
>;
export type SubscribeManyGroupMessagesOutput = z.infer<
  typeof subscribeManyGroupMessagesOutputSchema
>;
export type AvailableKeyPackage = z.infer<typeof availableKeyPackageSchema>;
export type PendingWelcome = z.infer<typeof pendingWelcomeSchema>;
export type GroupMessage = z.infer<typeof groupMessageSchema>;
