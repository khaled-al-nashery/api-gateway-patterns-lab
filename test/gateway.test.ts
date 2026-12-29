import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import routes from "../config/routes.json" with { type: "json" };
import { startBffServices, startOrderService, startProductService } from "../src/backends.ts";
import { startApiGateway } from "../src/gateway.ts";
import { signJwt } from "../src/jwt.ts";
import { runRetryStormLab } from "../src/retry-storm-lab.ts";

const TEST_SECRET = "test-secret-key-2026";

test("JWT auth enforces 401 without token and forwards X-Auth-Subject & X-Correlation-ID", async () => {
  const orders = await startOrderService();
  const gateway = await startApiGateway({
    routes,
    upstreams: { orders: orders.baseUrl },
    jwtSecret: TEST_SECRET,
  });
  try {
    const unauth = await fetch(`${gateway.baseUrl}/api/orders`, { method: "POST" });
    assert.equal(unauth.status, 401);

    const token = signJwt({ sub: "alice-99" }, TEST_SECRET, 60);
    const ok = await fetch(`${gateway.baseUrl}/api/orders`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-correlation-id": "corr-fixed-123",
      },
      body: JSON.stringify({ sku: "SKU-BOOK" }),
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.headers.get("x-correlation-id"), "corr-fixed-123");
    const body = (await ok.json()) as { userId: string; corrId: string };
    assert.equal(body.userId, "alice-99");
    assert.equal(body.corrId, "corr-fixed-123");
  } finally {
    await Promise.all([gateway.close(), orders.close()]);
  }
});

test("rate limiter returns 429 with Retry-After when client exceeds bucket capacity", async () => {
  const products = await startProductService();
  const gateway = await startApiGateway({
    routes,
    upstreams: { products: products.baseUrl },
    jwtSecret: TEST_SECRET,
    rateLimitCapacityOverride: 2,
    rateLimitRefillPerMinuteOverride: 2,
  });
  try {
    const r1 = await fetch(`${gateway.baseUrl}/api/products/1`, { headers: { "x-client-id": "c1" } });
    const r2 = await fetch(`${gateway.baseUrl}/api/products/1`, { headers: { "x-client-id": "c1" } });
    const r3 = await fetch(`${gateway.baseUrl}/api/products/1`, { headers: { "x-client-id": "c1" } });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429);
    assert.ok(Number(r3.headers.get("retry-after")) >= 1);
  } finally {
    await Promise.all([gateway.close(), products.close()]);
  }
});

test("circuit breaker opens after threshold and fast-fails without hitting upstream", async () => {
  const products = await startProductService();
  products.setDegraded(true);
  const gateway = await startApiGateway({
    routes,
    upstreams: { products: products.baseUrl },
    jwtSecret: TEST_SECRET,
    breakerFailureThreshold: 3,
    breakerCooldownMs: 30_000,
  });
  try {
    for (let i = 0; i < 6; i++) {
      const res = await fetch(`${gateway.baseUrl}/api/products/1`, {
        headers: { "x-client-id": `cb-${i}` },
      });
      assert.equal(res.status, 503);
    }
    assert.equal(products.getUpstreamHitCount(), 3);
    const breaker = gateway.getBreaker("products")!;
    assert.equal(breaker.state, "OPEN");
    assert.equal(breaker.fastFailedCount, 3);
  } finally {
    await Promise.all([gateway.close(), products.close()]);
  }
});

test("retry storm lab shows massive downstream amplification reduction with edge breaker", () => {
  const result = runRetryStormLab(100, 0.85);
  assert.ok(result.unboundedRetries.downstreamCalls > result.edgeBreaker.downstreamCalls * 10);
  assert.ok(result.edgeBreaker.fastFailed > 80);
});

test("Web BFF and Mobile BFF shape payloads independently behind gateway", async () => {
  const products = await startProductService();
  const { webBff, mobileBff } = await startBffServices(products.baseUrl);
  const gateway = await startApiGateway({
    routes,
    upstreams: {
      products: products.baseUrl,
      "web-bff": webBff.baseUrl,
      "mobile-bff": mobileBff.baseUrl,
    },
    jwtSecret: TEST_SECRET,
  });
  try {
    const webText = await (await fetch(`${gateway.baseUrl}/web/product-summary/42`)).text();
    const mobileText = await (await fetch(`${gateway.baseUrl}/mobile/product-summary/42`)).text();
    assert.ok(Buffer.byteLength(mobileText) < Buffer.byteLength(webText) * 0.4);
    const mobileJson = JSON.parse(mobileText) as Record<string, unknown>;
    assert.equal(mobileJson.client, "mobile");
    assert.equal(mobileJson.warehouses, undefined);
  } finally {
    await Promise.all([gateway.close(), webBff.close(), mobileBff.close(), products.close()]);
  }
});

test("routes.json prefixes are all documented in openapi/gateway.yaml", () => {
  const yaml = fs.readFileSync(new URL("../openapi/gateway.yaml", import.meta.url), "utf8");
  for (const route of routes) {
    assert.ok(yaml.includes(route.prefix), `Missing OpenAPI path for prefix ${route.prefix}`);
  }
});
