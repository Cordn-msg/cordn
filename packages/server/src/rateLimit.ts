export interface TokenBucketRateLimitConfig {
  enabled: boolean;
  refillPerMinute: number;
  burst: number;
  idleTtlMs: number;
}

interface TokenBucketState {
  tokens: number;
  lastRefillAt: number;
  lastSeenAt: number;
}

function clampNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Sweep cadence for idle buckets. Bounded so eviction never lags the
 *  configured TTL by more than a minute. */
const SWEEP_INTERVAL_CAP_MS = 60_000;

export class TokenBucketRateLimiter {
  private readonly buckets = new Map<string, TokenBucketState>();
  private readonly enabled: boolean;
  private readonly burst: number;
  private readonly idleTtlMs: number;
  private readonly refillTokensPerMs: number;
  private readonly sweepTimer: ReturnType<typeof setInterval> | null;

  constructor(config: TokenBucketRateLimitConfig) {
    this.enabled = config.enabled;
    this.burst = clampNonNegative(config.burst);
    this.idleTtlMs = clampNonNegative(config.idleTtlMs);
    this.refillTokensPerMs = clampNonNegative(config.refillPerMinute) / 60_000;

    // Idle eviction runs on a timer, not inside `check`: scanning every bucket
    // per request made cost quadratic in the number of distinct identities,
    // which one cheap pubkey per request can inflate at will.
    this.sweepTimer =
      this.enabled && this.idleTtlMs > 0
        ? setInterval(
            () => this.sweep(),
            Math.min(this.idleTtlMs, SWEEP_INTERVAL_CAP_MS),
          )
        : null;
    this.sweepTimer?.unref?.();
  }

  close(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
    }
  }

  /** Drop buckets unused for `idleTtlMs`. Exposed for shutdown and tests. */
  sweep(now: number = Date.now()): void {
    if (this.idleTtlMs <= 0 || this.buckets.size === 0) {
      return;
    }

    for (const [key, bucket] of this.buckets.entries()) {
      if (now - bucket.lastSeenAt >= this.idleTtlMs) {
        this.buckets.delete(key);
      }
    }
  }

  /** `cost` lets one instance meter bytes instead of whole requests. */
  check(key: string, now: number = Date.now(), cost = 1): boolean {
    if (!this.enabled) {
      return true;
    }

    if (cost <= 0 || cost > this.burst) {
      return false;
    }

    const bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.burst < cost) {
        return false;
      }

      this.buckets.set(key, {
        tokens: this.burst - cost,
        lastRefillAt: now,
        lastSeenAt: now,
      });
      return true;
    }

    const elapsedMs = Math.max(0, now - bucket.lastRefillAt);
    const refilledTokens = elapsedMs * this.refillTokensPerMs;
    const availableTokens = Math.min(
      this.burst,
      bucket.tokens + refilledTokens,
    );

    bucket.lastRefillAt = now;
    bucket.lastSeenAt = now;

    if (availableTokens < cost) {
      bucket.tokens = availableTokens;
      return false;
    }

    bucket.tokens = availableTokens - cost;
    return true;
  }
}
