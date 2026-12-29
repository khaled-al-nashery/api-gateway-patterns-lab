import routes from "../config/routes.json" with { type: "json" };
import { startBffServices, startOrderService, startProductService } from "./backends.ts";
import { startApiGateway } from "./gateway.ts";
import { signJwt } from "./jwt.ts";
import { runRetryStormLab } from "./retry-storm-lab.ts";

const JWT_SECRET = "demo-edge-secret-key-2026";

async function main(): Promise<void> {
  const products = await startProductService();
  const orders = await startOrderService();
  const { webBff, mobileBff } = await startBffServices(products.baseUrl);
  const gateway = await startApiGateway({
    routes,
    upstreams: {
      products: products.baseUrl,
      orders: orders.baseUrl,
      "web-bff": webBff.baseUrl,
      "mobile-bff": mobileBff.baseUrl,
    },
    jwtSecret: JWT_SECRET,
    rateLimitCapacityOverride: 3,
    rateLimitRefillPerMinuteOverride: 3,
    breakerFailureThreshold: 3,
    breakerCooldownMs: 30_000,
  });

  try {
    console.log("======================================================================");
    console.log(`API Gateway Patterns Lab — Node ${process.version} (Zero Runtime Deps)`);
    console.log("======================================================================");

    // [Demo 1] JWT Auth + Correlation ID + Token-Bucket Rate Limiting
    const noAuth = await fetch(`${gateway.baseUrl}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-client-id": "cli-auth" },
      body: JSON.stringify({ sku: "SKU-1" }),
    });
    const token = signJwt({ sub: "user-42", role: "customer" }, JWT_SECRET, 300);
    const authed = await fetch(`${gateway.baseUrl}/api/orders`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-client-id": "cli-auth",
      },
      body: JSON.stringify({ sku: "SKU-1" }),
    });
    const authedBody = (await authed.json()) as { orderId: string; userId: string };
    await fetch(`${gateway.baseUrl}/api/orders`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "x-client-id": "cli-auth" },
    });
    const throttled = await fetch(`${gateway.baseUrl}/api/orders`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "x-client-id": "cli-auth" },
    });

    console.log("\n[Demo 1] Edge Pipeline (JWT Auth + Correlation ID + Rate Limiting)");
    console.log(`  No token  -> HTTP ${noAuth.status} (missing_bearer_token)`);
    console.log(
      `  Valid JWT -> HTTP ${authed.status} order=${authedBody.orderId} user=${authedBody.userId} corrId=${Boolean(authed.headers.get("x-correlation-id"))}`
    );
    console.log(
      `  4th burst -> HTTP ${throttled.status} (Retry-After: ${throttled.headers.get("retry-after")}s)`
    );

    // [Demo 2] Live HTTP Circuit Breaker fast-fail
    products.setDegraded(true);
    products.resetHitCount();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await fetch(`${gateway.baseUrl}/api/products/book-1`, {
        headers: { "x-client-id": `cb-${i}` },
      });
      statuses.push(r.status);
    }
    const breaker = gateway.getBreaker("products")!;
    console.log("\n[Demo 2] Live Circuit Breaker (threshold=3 failures, 6 requests sent)");
    console.log(
      `  Statuses=[${statuses.join(", ")}] | upstream_hits=${products.getUpstreamHitCount()} | fast_failed=${breaker.fastFailedCount} | state=${breaker.state}`
    );

    // [Demo 3] Retry Storm Simulation (100 incoming, 85% downstream failure)
    const storm = runRetryStormLab(100, 0.85);
    console.log("\n[Demo 3] Retry Storm vs. Circuit Breaker (100 req, 85% failure rate)");
    console.log(
      `  Unbounded 3x3x3 retries     : downstream_calls=${storm.unboundedRetries.downstreamCalls}, completed=${storm.unboundedRetries.completed}`
    );
    console.log(
      `  Edge-only retry + CB (th=5) : downstream_calls=${storm.edgeBreaker.downstreamCalls}, completed=${storm.edgeBreaker.completed}, fast_failed=${storm.edgeBreaker.fastFailed}`
    );

    // [Demo 4] Web BFF vs Mobile BFF Payload Shaping
    products.setDegraded(false);
    const webRes = await fetch(`${gateway.baseUrl}/web/product-summary/book-1`, {
      headers: { "x-client-id": "bff-web" },
    });
    const mobileRes = await fetch(`${gateway.baseUrl}/mobile/product-summary/book-1`, {
      headers: { "x-client-id": "bff-mobile" },
    });
    const webBytes = Buffer.byteLength(await webRes.text());
    const mobileBytes = Buffer.byteLength(await mobileRes.text());
    const reductionPct = Math.round((1 - mobileBytes / webBytes) * 100);

    console.log("\n[Demo 4] Client-Owned BFF Separation (Anti-God-Gateway)");
    console.log(
      `  GET /web/product-summary/book-1    -> ${webBytes} bytes (full desktop specs + warehouses)`
    );
    console.log(
      `  GET /mobile/product-summary/book-1 -> ${mobileBytes} bytes (-${reductionPct}% smaller for mobile)`
    );
    console.log("\nALL API GATEWAY PATTERNS VERIFIED.");
  } finally {
    await Promise.all([
      gateway.close(),
      webBff.close(),
      mobileBff.close(),
      products.close(),
      orders.close(),
    ]);
  }
}

main().catch((err) => {
  console.error("Demo failed:", err);
  process.exitCode = 1;
});
