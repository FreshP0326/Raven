import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

interface LegacySessionPayload {
  exp: number;
  role: SessionRole;
  sessionId?: string;
}

export type SessionRole = "admin" | "guest";
export type SessionPrincipal =
  | { kind: "admin"; exp: number; sessionId?: string }
  | { kind: "legacyGuest"; exp: number; sessionId?: string }
  | { kind: "share"; exp: number; shareId: string; sessionVersion: number; sessionId?: string };

function sign(encoded: string, secret: string): string {
  return createHmac("sha256", secret).update(encoded).digest("base64url");
}

export function createSession(
  secret: string,
  ttlSeconds: number,
  now = Date.now(),
  role: SessionRole = "admin",
  sessionId?: string,
): string {
  const payload: LegacySessionPayload = {
    exp: Math.floor(now / 1000) + ttlSeconds,
    role,
    ...(sessionId ? { sessionId } : {}),
  };
  return encodeSession(payload, secret);
}

export function createShareSession(
  secret: string,
  ttlSeconds: number,
  shareId: string,
  sessionVersion: number,
  now = Date.now(),
  sessionId?: string,
): string {
  return encodeSession({
    kind: "share",
    exp: Math.floor(now / 1000) + ttlSeconds,
    shareId,
    sessionVersion,
    ...(sessionId ? { sessionId } : {}),
  }, secret);
}

function encodeSession(payload: object, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${sign(encoded, secret)}`;
}

export function readSessionPrincipal(token: string | undefined, secret: string, now = Date.now()): SessionPrincipal | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, provided] = parts;
  if (!encoded || !provided) return null;
  const expected = sign(encoded, secret);
  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided);
  if (expectedBuffer.length !== providedBuffer.length || !timingSafeEqual(expectedBuffer, providedBuffer)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    const exp = parsed && typeof parsed === "object" ? Reflect.get(parsed, "exp") : null;
    const role = parsed && typeof parsed === "object" ? Reflect.get(parsed, "role") : null;
    const kind = parsed && typeof parsed === "object" ? Reflect.get(parsed, "kind") : null;
    const sessionId = parsed && typeof parsed === "object" ? Reflect.get(parsed, "sessionId") : undefined;
    if (typeof exp !== "number" || exp <= Math.floor(now / 1000)) return null;
    if (sessionId !== undefined && (typeof sessionId !== "string" || sessionId.length < 1 || sessionId.length > 128)) return null;
    const session = sessionId === undefined ? {} : { sessionId };
    if (role === "admin") return { kind: "admin", exp, ...session };
    if (role === "guest") return { kind: "legacyGuest", exp, ...session };
    if (kind === "admin") return { kind: "admin", exp, ...session };
    if (kind === "legacyGuest") return { kind: "legacyGuest", exp, ...session };
    if (kind === "share") {
      const shareId = Reflect.get(parsed as object, "shareId");
      const sessionVersion = Reflect.get(parsed as object, "sessionVersion");
      if (typeof shareId === "string" && Number.isInteger(sessionVersion) && Number(sessionVersion) > 0) {
        return { kind, exp, shareId, sessionVersion: Number(sessionVersion), ...session };
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function readSessionRole(token: string | undefined, secret: string, now = Date.now()): SessionRole | null {
  const principal = readSessionPrincipal(token, secret, now);
  if (principal?.kind === "admin") return "admin";
  if (principal?.kind === "legacyGuest") return "guest";
  return null;
}

export function verifySession(token: string | undefined, secret: string, now = Date.now()): boolean {
  return readSessionPrincipal(token, secret, now) !== null;
}

export function passwordsMatch(received: string, expected: string): boolean {
  const left = createHmac("sha256", "raven-password").update(received).digest();
  const right = createHmac("sha256", "raven-password").update(expected).digest();
  return timingSafeEqual(left, right);
}

export function createShareToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashShareToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function hashSharePassword(password: string, salt = randomBytes(16).toString("base64url")): { hash: string; salt: string } {
  return { hash: scryptSync(password, salt, 32).toString("base64url"), salt };
}

export function verifySharePassword(password: string, salt: string, expectedHash: string): boolean {
  const received = scryptSync(password, salt, 32);
  const expected = Buffer.from(expectedHash, "base64url");
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export function rotateSession(
  oldToken: string,
  secret: string,
  ttlSeconds: number,
  now = Date.now(),
): string | null {
  const principal = readSessionPrincipal(oldToken, secret, now);
  if (!principal) return null;

  // 重新签发新token
  if (principal.kind === "admin") {
    return createSession(secret, ttlSeconds, now, "admin");
  }
  if (principal.kind === "legacyGuest") {
    return createSession(secret, ttlSeconds, now, "guest");
  }
  if (principal.kind === "share") {
    return createShareSession(
      secret,
      ttlSeconds,
      principal.shareId,
      principal.sessionVersion,
      now,
    );
  }
  return null;
}
