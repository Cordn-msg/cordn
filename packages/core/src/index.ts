/**
 * @cordn/core — shared foundation for all cordn packages.
 *
 * Wire contracts (zod schemas + inferred types + method names), leaf codecs
 * (base64, MLS framing, last-resort key-package extension, group metadata +
 * coordinator routing), and the consumed-ref value types. Transport-agnostic
 * and dependency-light (zod, ts-mls): no coordinator state, no Nostr
 * transport.
 */
export * from "./contracts.ts";
export * from "./mlsCodec.ts";
export * from "./groupPayload.ts";
export * from "./liveSignal.ts";
export * from "./liveSignalState.ts";
export * from "./lastResortKeyPackage.ts";
export * from "./groupMetadata.ts";
export * from "./pubkey.ts";
export { decodeBase64, encodeBase64, assertNonEmptyBase64 } from "./base64.ts";
export {
  encodeGroupRef,
  decodeGroupRef,
  isGroupRef,
  type GroupRef,
} from "./groupRef.ts";
export type { ConsumedWelcomeRef, ConsumedJoinRequestRef } from "./refs.ts";
