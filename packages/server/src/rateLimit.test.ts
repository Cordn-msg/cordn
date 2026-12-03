import { describe, expect, test } from "vitest";

import { TokenBucketRateLimiter } from "./rateLimit.ts";

const config = {
  enabled: true,
  refillPerMinute: 0,
  burst: 2,
  idleTtlMs: 1_000,
};

describe("TokenBucketRateLimiter", () => {
  test("holds cost against the bucket instead of one token per unit", () => {
    const limiter = new TokenBucketRateLimiter({
      ...config,
      burst: 1_000,
    });

    expect(limiter.check("inbound", 0, 600)).toBe(true);
    expect(limiter.check("inbound", 0, 600)).toBe(false);
    expect(limiter.check("inbound", 0, 400)).toBe(true);
    expect(limiter.check("other", 0, 1_000)).toBe(true);
    limiter.close();
  });

  test("rejects a cost larger than the burst instead of draining the bucket", () => {
    const limiter = new TokenBucketRateLimiter({ ...config, burst: 10 });

    expect(limiter.check("inbound", 0, 11)).toBe(false);
    expect(limiter.check("inbound", 0, 10)).toBe(true);
    limiter.close();
  });

  test("sweeps idle buckets on demand and inside a bounded interval", () => {
    const limiter = new TokenBucketRateLimiter(config);
    const start = 1_000_000;

    expect(limiter.check("alice", start)).toBe(true);
    expect(limiter.check("alice", start)).toBe(true);
    expect(limiter.check("alice", start)).toBe(false);

    // Still idle-but-live: the bucket keeps its spent tokens.
    limiter.sweep(start + 999);
    expect(limiter.check("alice", start + 999)).toBe(false);

    // Past the TTL the identity starts fresh with a full burst.
    limiter.sweep(start + 1_999);
    expect(limiter.check("alice", start + 1_999)).toBe(true);
    limiter.close();
  });

  test("disabled limits admit every request", () => {
    const limiter = new TokenBucketRateLimiter({ ...config, enabled: false });

    for (let index = 0; index < 10; index += 1) {
      expect(limiter.check("alice", 0)).toBe(true);
    }
    limiter.close();
  });
});
