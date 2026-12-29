import { CircuitBreaker } from "./resilience.ts";

export interface RetryStormResult {
  incomingRequests: number;
  failureRate: number;
  unboundedRetries: {
    downstreamCalls: number;
    completed: number;
  };
  edgeBreaker: {
    downstreamCalls: number;
    completed: number;
    fastFailed: number;
  };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic comparison of 100 incoming requests hitting a degraded downstream (85% failure):
 * - Strategy A: Unbounded per-hop retries (3x3x3 across Gateway -> Service A -> Service B).
 * - Strategy B: Edge-only bounded retry (max 1 retry) + Circuit Breaker (opens after 5 failures).
 */
export function runRetryStormLab(
  incomingRequests: number = 100,
  failureRate: number = 0.85
): RetryStormResult {
  // Strategy A: 3 x 3 x 3 multiplicative retry amplification
  const rngA = mulberry32(42);
  let callsA = 0;
  let completedA = 0;

  for (let i = 0; i < incomingRequests; i++) {
    let requestOk = false;
    for (let gwTry = 0; gwTry < 3 && !requestOk; gwTry++) {
      for (let svcATry = 0; svcATry < 3 && !requestOk; svcATry++) {
        for (let svcBTry = 0; svcBTry < 3 && !requestOk; svcBTry++) {
          callsA++;
          if (rngA() >= failureRate) {
            requestOk = true;
            completedA++;
          }
        }
      }
    }
  }

  // Strategy B: Edge-only retry (2 attempts max) + circuit breaker (threshold=5, long cooldown)
  const rngB = mulberry32(42);
  const breaker = new CircuitBreaker(5, 60_000);
  let callsB = 0;
  let completedB = 0;
  let fastFailedB = 0;

  for (let i = 0; i < incomingRequests; i++) {
    if (!breaker.allowRequest(0)) {
      fastFailedB++;
      continue;
    }

    let ok = false;
    for (let attempt = 0; attempt < 2 && !ok; attempt++) {
      callsB++;
      if (rngB() >= failureRate) {
        ok = true;
        breaker.recordSuccess();
        completedB++;
      } else {
        breaker.recordFailure(0);
        if (breaker.state === "OPEN") {
          break;
        }
      }
    }
  }

  return {
    incomingRequests,
    failureRate,
    unboundedRetries: {
      downstreamCalls: callsA,
      completed: completedA,
    },
    edgeBreaker: {
      downstreamCalls: callsB,
      completed: completedB,
      fastFailed: fastFailedB,
    },
  };
}
