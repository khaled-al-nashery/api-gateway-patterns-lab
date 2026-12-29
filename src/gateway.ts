import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { verifyJwt } from "./jwt.ts";
import { CircuitBreaker, TokenBucketRateLimiter } from "./resilience.ts";
import type { RunningHttpService } from "./backends.ts";

export interface GatewayRoute {
  prefix: string;
  service: string;
  authRequired: boolean;
  rateLimitPerMinute: number;
  timeoutMs: number;
}

export interface GatewayOptions {
  routes: GatewayRoute[];
  upstreams: Record<string, string>;
  jwtSecret: string;
  rateLimitCapacityOverride?: number;
  rateLimitRefillPerMinuteOverride?: number;
  breakerFailureThreshold?: number;
  breakerCooldownMs?: number;
}

export interface GatewayHandle extends RunningHttpService {
  getBreaker: (service: string) => CircuitBreaker | undefined;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string>
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export async function startApiGateway(options: GatewayOptions): Promise<GatewayHandle> {
  const limiter = new TokenBucketRateLimiter();
  const breakers = new Map<string, CircuitBreaker>();
  for (const service of Object.keys(options.upstreams)) {
    breakers.set(
      service,
      new CircuitBreaker(
        options.breakerFailureThreshold ?? 3,
        options.breakerCooldownMs ?? 5_000
      )
    );
  }

  const server = http.createServer(async (req, res) => {
    const incomingUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const corrId = String(req.headers["x-correlation-id"] ?? crypto.randomUUID());
    const baseHeaders: Record<string, string> = { "x-correlation-id": corrId };

    // 1. Declarative route match
    const route = options.routes.find((r) => incomingUrl.pathname.startsWith(r.prefix));
    if (!route) {
      sendJson(res, 404, { error: "route_not_found" }, baseHeaders);
      return;
    }

    // 2. Per-client token-bucket rate limiting
    const clientId = String(req.headers["x-client-id"] ?? req.socket.remoteAddress ?? "default");
    const capacity = options.rateLimitCapacityOverride ?? route.rateLimitPerMinute;
    const refill = options.rateLimitRefillPerMinuteOverride ?? route.rateLimitPerMinute;
    const rl = limiter.check(`${clientId}:${route.service}`, capacity, refill);
    baseHeaders["x-ratelimit-remaining"] = String(rl.remaining);
    if (!rl.allowed) {
      baseHeaders["retry-after"] = String(rl.retryAfterSec);
      sendJson(res, 429, { error: "rate_limit_exceeded" }, baseHeaders);
      return;
    }

    // 3. Edge JWT authentication
    let authSubject: string | undefined;
    if (route.authRequired) {
      const authHeader = String(req.headers["authorization"] ?? "");
      if (!authHeader.startsWith("Bearer ")) {
        sendJson(res, 401, { error: "missing_bearer_token" }, baseHeaders);
        return;
      }
      const token = authHeader.slice("Bearer ".length).trim();
      const verified = verifyJwt(token, options.jwtSecret);
      if (!verified.valid) {
        sendJson(res, 401, { error: verified.reason }, baseHeaders);
        return;
      }
      authSubject = verified.claims.sub;
    }

    // 4. Circuit breaker protection
    const breaker = breakers.get(route.service);
    if (!breaker || !breaker.allowRequest()) {
      sendJson(
        res,
        503,
        { error: "circuit_open", service: route.service },
        baseHeaders
      );
      return;
    }

    // 5. Proxy request with strict timeout
    const upstreamBase = options.upstreams[route.service];
    const targetUrl = `${upstreamBase}${incomingUrl.pathname}${incomingUrl.search}`;
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);

    try {
      const forwardHeaders: Record<string, string> = {
        "x-correlation-id": corrId,
      };
      if (req.headers["content-type"]) {
        forwardHeaders["content-type"] = String(req.headers["content-type"]);
      }
      if (authSubject) {
        forwardHeaders["x-auth-subject"] = authSubject;
      }

      const upstreamRes = await fetch(targetUrl, {
        method: req.method,
        headers: forwardHeaders,
        body: body && body.length > 0 ? new Uint8Array(body) : undefined,
        signal: AbortSignal.timeout(route.timeoutMs),
      });

      if (upstreamRes.status >= 500) {
        breaker.recordFailure();
      } else {
        breaker.recordSuccess();
      }

      const payload = Buffer.from(await upstreamRes.arrayBuffer());
      res.writeHead(upstreamRes.status, {
        "content-type": upstreamRes.headers.get("content-type") ?? "application/json",
        "content-length": payload.length,
        ...baseHeaders,
      });
      res.end(payload);
    } catch {
      breaker.recordFailure();
      sendJson(
        res,
        503,
        { error: "upstream_timeout_or_error", service: route.service },
        baseHeaders
      );
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        getBreaker: (service: string) => breakers.get(service),
        close: () =>
          new Promise<void>((res, rej) => {
            server.close((err) => (err ? rej(err) : res()));
          }),
      });
    });
  });
}
