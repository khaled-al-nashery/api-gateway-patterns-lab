interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

export class TokenBucketRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  check(
    clientKey: string,
    capacity: number,
    refillPerMinute: number,
    nowMs: number = Date.now()
  ): { allowed: boolean; remaining: number; retryAfterSec: number } {
    const refillPerMs = refillPerMinute / 60_000;
    let bucket = this.buckets.get(clientKey);
    if (!bucket) {
      bucket = { tokens: capacity, lastRefillMs: nowMs };
      this.buckets.set(clientKey, bucket);
    } else {
      const elapsed = Math.max(0, nowMs - bucket.lastRefillMs);
      bucket.tokens = Math.min(capacity, bucket.tokens + elapsed * refillPerMs);
      bucket.lastRefillMs = nowMs;
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        retryAfterSec: 0,
      };
    }

    const deficit = 1 - bucket.tokens;
    const retryAfterSec = Math.max(1, Math.ceil(deficit / refillPerMs / 1000));
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec,
    };
  }
}

export type BreakerState = "CLOSED" | "OPEN" | "HALF_OPEN";

export class CircuitBreaker {
  state: BreakerState = "CLOSED";
  consecutiveFailures = 0;
  fastFailedCount = 0;
  private openedAtMs = 0;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  constructor(failureThreshold: number = 3, cooldownMs: number = 5_000) {
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
  }

  allowRequest(nowMs: number = Date.now()): boolean {
    if (this.state === "CLOSED" || this.state === "HALF_OPEN") {
      return true;
    }
    if (nowMs - this.openedAtMs >= this.cooldownMs) {
      this.state = "HALF_OPEN";
      return true;
    }
    this.fastFailedCount++;
    return false;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.state = "CLOSED";
  }

  recordFailure(nowMs: number = Date.now()): void {
    this.consecutiveFailures++;
    if (this.state === "HALF_OPEN" || this.consecutiveFailures >= this.failureThreshold) {
      this.state = "OPEN";
      this.openedAtMs = nowMs;
    }
  }
}
