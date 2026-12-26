import { createHmac, timingSafeEqual } from "node:crypto";

export interface MediaAccessToken {
  scope: string;
  expiresAt: number;
}

function signature(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function createMediaAccess(scope: string, secret: string, windowSeconds: number, now = Date.now()): { token: string; expiresAt: number } {
  const windowMs = Math.max(60, windowSeconds) * 1_000;
  const earlyRolloverMs = Math.min(5 * 60_000, Math.floor(windowMs / 3));
  const expiresAt = Math.ceil((now + earlyRolloverMs) / windowMs) * windowMs;
  const encodedScope = Buffer.from(scope, "utf8").toString("base64url");
  const payload = `v1.${encodedScope}.${expiresAt}`;
  return { token: `${payload}.${signature(secret, payload)}`, expiresAt };
}

export function readMediaAccess(token: string | undefined, secret: string, now = Date.now()): MediaAccessToken | null {
  if (!token || token.length > 512) return null;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  const expiresAt = Number(parts[2]);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return null;
  const payload = parts.slice(0, 3).join(".");
  const expected = Buffer.from(signature(secret, payload));
  const supplied = Buffer.from(parts[3]);
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null;
  try {
    const scope = Buffer.from(parts[1], "base64url").toString("utf8");
    return scope ? { scope, expiresAt } : null;
  } catch {
    return null;
  }
}
