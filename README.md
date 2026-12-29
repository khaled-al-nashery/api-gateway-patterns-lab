# api-gateway-patterns-lab

[![CI](https://github.com/khaled-al-nashery/api-gateway-patterns-lab/actions/workflows/ci.yml/badge.svg)](https://github.com/khaled-al-nashery/api-gateway-patterns-lab/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Zero-dependency TypeScript/Node.js 24 **API Gateway** lab covering declarative route configuration (`config/routes.json` + OpenAPI 3.1 contract), **HS256 JWT edge auth**, **token-bucket rate limiting**, **circuit breaker fast-fail**, **retry-storm amplification simulation (`3×3×3` vs. edge-only retry + breaker)**, and **Web vs. Mobile BFF separation**.

Companion repository for **[API Gateway in Microservices: Request Flow & Examples](https://alnashiri.dev/posts/api-gateway-in-microservices/)** on [Alnashiri.dev](https://alnashiri.dev/).

---

## Request Flow Architecture

```mermaid
flowchart LR
    C["External Clients"] --> GW["API Gateway\n(routes.json)"]
    GW --> RL["Token Bucket\nRate Limit"]
    RL --> JWT["HS256 JWT Check\n+ X-Correlation-ID"]
    JWT --> CB["Per-Service\nCircuit Breaker"]
    CB --> P["Product Service\n/api/products"]
    CB --> O["Order Service\n/api/orders"]
    CB --> WB["Web BFF\n689 B payload"]
    CB --> MB["Mobile BFF\n115 B (-83%)"]
    WB --> P
    MB --> P
```

---

## Verified Execution Output

All 6 tests and 4 demonstrations ran locally on Node.js `v24.16.0` with zero runtime dependencies, and are re-verified on every push by GitHub Actions CI:

![Verified API Gateway & Retry Storm Lab Output](docs/demo-output.png)

> **Simulation note:** Because this repo uses a deterministic seeded PRNG (`mulberry32(42)`), `npm run demo` yields exact repeatable numbers on any machine (`649` downstream calls for unbounded `3×3×3` retries vs. `8` calls and `95` fast-fails with edge-only retry + circuit breaker).

---

## Quickstart

Requires **Node.js `>= 22.5.0`** (tested on `v24.16.0`). Zero Docker needed.

```bash
npm ci
npm run typecheck
npm test
npm run demo
```

---

## Project Structure

| Path | Purpose |
| :--- | :--- |
| `config/routes.json` | Declarative edge route table (prefix, auth flag, rate limit, timeout) |
| `openapi/gateway.yaml` | OpenAPI 3.1.0 edge contract verified against `routes.json` in tests |
| `src/jwt.ts` | Minimal HS256 JWT signer/verifier using `node:crypto` (`timingSafeEqual`) |
| `src/resilience.ts` | `TokenBucketRateLimiter` and `CircuitBreaker` (`CLOSED / OPEN / HALF_OPEN`) |
| `src/gateway.ts` | Declarative edge HTTP proxy enforcing correlation ID, rate limits, JWT, and breakers |
| `src/backends.ts` | Product Service (degradable), Order Service, `web-bff`, and `mobile-bff` |
| `src/retry-storm-lab.ts` | Seeded simulation comparing `3×3×3` retries against edge-only retry + circuit breaker |
| `src/demo.ts` | End-to-end runnable output covering Demos 1–4 |
| `test/gateway.test.ts` | 6 `node:test` assertions covering auth, `429`, breaker fast-fail, storm lab, BFFs, and OpenAPI parity |
| `.github/workflows/ci.yml` | GitHub Actions CI running typecheck, tests, and demo on Node 24 |

---

## Author & References

- **Author:** [Khaled Al-Nashery](https://alnashiri.dev/about/) · [GitHub](https://github.com/khaled-al-nashery) · [LinkedIn](https://www.linkedin.com/in/khaled-al-nashery/)
- **Article:** [API Gateway in Microservices: Request Flow & Examples](https://alnashiri.dev/posts/api-gateway-in-microservices/)
- **Pattern reference:** [Microservices.io — API Gateway](https://microservices.io/patterns/apigateway.html) · [Sam Newman — BFF Pattern](https://samnewman.io/patterns/architectural/bff/)
- **License:** [MIT](LICENSE)
