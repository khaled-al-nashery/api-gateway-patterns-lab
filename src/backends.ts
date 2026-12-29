import http from "node:http";
import type { AddressInfo } from "node:net";

export interface RunningHttpService {
  baseUrl: string;
  close: () => Promise<void>;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function listen(server: http.Server): Promise<RunningHttpService> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((res, rej) => {
            server.close((err) => (err ? rej(err) : res()));
          }),
      });
    });
  });
}

export interface ProductServiceHandle extends RunningHttpService {
  setDegraded: (degraded: boolean) => void;
  getUpstreamHitCount: () => number;
  resetHitCount: () => void;
}

export async function startProductService(): Promise<ProductServiceHandle> {
  let degraded = false;
  let hits = 0;

  const server = http.createServer((req, res) => {
    hits++;
    const corrId = String(req.headers["x-correlation-id"] ?? "");
    const headers: Record<string, string> = corrId ? { "x-correlation-id": corrId } : {};

    if (degraded) {
      sendJson(res, 503, { error: "product_upstream_overloaded" }, headers);
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = url.pathname.match(/^\/api\/products\/([^/]+)$/);
    if (req.method === "GET" && match) {
      sendJson(
        res,
        200,
        {
          id: match[1],
          title: "Distributed Systems Architecture Guide",
          subtitle: "Practical trade-offs for scaling backend platforms",
          priceCents: 4900,
          currency: "USD",
          inStock: true,
          description:
            "Covers bounded contexts, API gateway boundaries, database isolation, sagas, and contract-driven documentation with reproducible labs.",
          specs: {
            pages: 380,
            format: "Hardcover & Digital",
            edition: "2026 Second Edition",
            isbn: "978-0-000000-00-1",
          },
          warehouses: [
            { region: "eu-central", qty: 42, leadDays: 2 },
            { region: "me-central", qty: 28, leadDays: 1 },
            { region: "us-east", qty: 64, leadDays: 3 },
          ],
          reviewsSummary: {
            averageRating: 4.8,
            totalReviews: 129,
            verifiedBuyerShare: 0.94,
          },
        },
        headers
      );
      return;
    }

    sendJson(res, 404, { error: "not_found" }, headers);
  });

  const handle = await listen(server);
  return {
    ...handle,
    setDegraded: (value: boolean) => {
      degraded = value;
    },
    getUpstreamHitCount: () => hits,
    resetHitCount: () => {
      hits = 0;
    },
  };
}

export async function startOrderService(): Promise<RunningHttpService> {
  const orders: Array<{ orderId: string; userId: string; sku: string; corrId: string }> = [];

  const server = http.createServer(async (req, res) => {
    const corrId = String(req.headers["x-correlation-id"] ?? "");
    const authSubject = String(req.headers["x-auth-subject"] ?? "anonymous");
    const headers: Record<string, string> = corrId ? { "x-correlation-id": corrId } : {};
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "POST" && url.pathname === "/api/orders") {
      const body = await readJson(req);
      const record = {
        orderId: `ord-${orders.length + 1}`,
        userId: authSubject,
        sku: String(body.sku ?? "SKU-DEFAULT"),
        corrId,
      };
      orders.push(record);
      sendJson(res, 201, record, headers);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/orders") {
      sendJson(
        res,
        200,
        { orders: orders.filter((o) => o.userId === authSubject) },
        headers
      );
      return;
    }

    sendJson(res, 404, { error: "not_found" }, headers);
  });

  return listen(server);
}

/**
 * Client-owned BFFs prevent turning the central API Gateway into a "God Gateway".
 * - web-bff returns full desktop payload (specs, warehouses, reviews, description).
 * - mobile-bff trims to compact fields required by narrow mobile screens.
 */
export async function startBffServices(productServiceUrl: string): Promise<{
  webBff: RunningHttpService;
  mobileBff: RunningHttpService;
}> {
  const webServer = http.createServer(async (req, res) => {
    const corrId = String(req.headers["x-correlation-id"] ?? "");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = url.pathname.match(/^\/web\/product-summary\/([^/]+)$/);
    if (req.method === "GET" && match) {
      const upstream = await fetch(`${productServiceUrl}/api/products/${match[1]}`, {
        headers: corrId ? { "x-correlation-id": corrId } : {},
      });
      const product = (await upstream.json()) as Record<string, unknown>;
      sendJson(
        res,
        upstream.status,
        { client: "web", ...product },
        corrId ? { "x-correlation-id": corrId } : {}
      );
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  });

  const mobileServer = http.createServer(async (req, res) => {
    const corrId = String(req.headers["x-correlation-id"] ?? "");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = url.pathname.match(/^\/mobile\/product-summary\/([^/]+)$/);
    if (req.method === "GET" && match) {
      const upstream = await fetch(`${productServiceUrl}/api/products/${match[1]}`, {
        headers: corrId ? { "x-correlation-id": corrId } : {},
      });
      const product = (await upstream.json()) as {
        id: string;
        title: string;
        priceCents: number;
        inStock: boolean;
      };
      sendJson(
        res,
        upstream.status,
        {
          client: "mobile",
          id: product.id,
          title: product.title,
          priceCents: product.priceCents,
          inStock: product.inStock,
        },
        corrId ? { "x-correlation-id": corrId } : {}
      );
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  });

  const [webBff, mobileBff] = await Promise.all([listen(webServer), listen(mobileServer)]);
  return { webBff, mobileBff };
}
