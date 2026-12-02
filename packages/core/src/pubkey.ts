import { bytesToHex } from "@noble/hashes/utils.js";
import { bech32 } from "@scure/base";

/** NIP-19 `npub` length ceiling: 32 bytes plus prefix and checksum. */
const NPUB_MAX_LENGTH = 90;
const HEX_PUBKEY = /^[0-9a-f]{64}$/;

/**
 * Normalize a public-key *reference* to canonical lowercase hex. Accepts a
 * 64-character hex pubkey (any case, surrounding whitespace) or a NIP-19
 * `npub`; rejects every other bech32 type so callers cannot pass an nsec or
 * an nprofile where a bare identity is required.
 */
export function normalizePubkeyReference(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (HEX_PUBKEY.test(normalized)) {
    return normalized;
  }

  if (normalized.startsWith("npub1")) {
    try {
      const decoded = bech32.decode(
        normalized as `${string}1${string}`,
        NPUB_MAX_LENGTH,
      );
      const bytes = bech32.fromWords(decoded.words);
      if (decoded.prefix === "npub" && bytes.length === 32) {
        return bytesToHex(bytes);
      }
    } catch {
      // fall through to the uniform error below
    }
  }

  // Never echo the value: an `nsec` sent by mistake would land in server logs.
  throw new Error(
    "Invalid pubkey reference: expected a 64-char hex pubkey or an npub",
  );
}
