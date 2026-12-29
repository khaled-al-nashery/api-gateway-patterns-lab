import crypto from "node:crypto";

export interface JwtClaims {
  sub: string;
  role?: string;
  iat: number;
  exp: number;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, "base64url").toString("utf8");
}

function signHmac(data: string, secret: string): Buffer {
  return crypto.createHmac("sha256", secret).update(data).digest();
}

export function signJwt(
  payload: { sub: string; role?: string },
  secret: string,
  ttlSec: number = 300
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64UrlEncode(
    JSON.stringify({
      sub: payload.sub,
      ...(payload.role ? { role: payload.role } : {}),
      iat: now,
      exp: now + ttlSec,
    })
  );
  const signingInput = `${header}.${body}`;
  const sig = base64UrlEncode(signHmac(signingInput, secret));
  return `${signingInput}.${sig}`;
}

export function verifyJwt(
  token: string,
  secret: string
): { valid: true; claims: JwtClaims } | { valid: false; reason: string } {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return { valid: false, reason: "malformed_token" };
  }
  const [headerPart, payloadPart, signaturePart] = parts;
  const expected = signHmac(`${headerPart}.${payloadPart}`, secret);
  let actual: Buffer;
  try {
    actual = Buffer.from(signaturePart, "base64url");
  } catch {
    return { valid: false, reason: "invalid_signature_encoding" };
  }

  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    return { valid: false, reason: "invalid_signature" };
  }

  let claims: JwtClaims;
  try {
    claims = JSON.parse(base64UrlDecode(payloadPart)) as JwtClaims;
  } catch {
    return { valid: false, reason: "invalid_payload" };
  }

  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== "number" || claims.exp <= now) {
    return { valid: false, reason: "token_expired" };
  }
  if (typeof claims.sub !== "string" || claims.sub.length === 0) {
    return { valid: false, reason: "missing_subject" };
  }

  return { valid: true, claims };
}
