import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { createSession, createShareSession, readSessionPrincipal } from "./auth.js";
import { readMediaAccess } from "./media-access.js";
import { SessionStore } from "./session-store.js";
import type { PersistentSession } from "./session-store.js";

export const ADMIN_SESSION_COOKIE = "raven_session";
export const SHARE_SESSION_COOKIE = "raven_share_session";
export const MAX_SESSION_AGE_SECONDS = 60 * 60 * 24 * 180;

export interface AuthCookieOptions {
  httpOnly: true;
  sameSite: "lax";
  path: "/";
  secure: boolean;
  maxAge: number;
}
export interface IssuedSession {
  id: string;
  token: string;
  cookieName: typeof ADMIN_SESSION_COOKIE | typeof SHARE_SESSION_COOKIE;
  cookie: AuthCookieOptions;
  session: PersistentSession;
}

export interface ResolvedSession {
  session: PersistentSession;
  cookie?: IssuedSession;
  clearAdminCookie?: boolean;
}

export interface AuthRequest {
  headers: Record<string, string | string[] | undefined>;
}

type SessionIssue =
  | { role: "admin" | "guest"; hardExpiresAt?: number }
  | { role: "share"; shareId: string; sessionVersion: number; hardExpiresAt?: number };

/** Owns login, device sessions, revocation, and signed-cookie persistence. */
export class AuthService {
  private readonly sessionSecret: string;
  private readonly secureCookies: boolean;

  constructor(store: SessionStore, sessionSecret: string, secureCookies: boolean) {
    if (!sessionSecret || sessionSecret.includes("change-this")) throw new Error("SESSION_SECRET must be configured before AuthService starts");
    this.sessions = store;
    this.sessionSecret = sessionSecret;
    this.secureCookies = secureCookies;
  }

  private readonly sessions: SessionStore;

  issue(request: AuthRequest, input: SessionIssue): IssuedSession {
    return this.issueWithId(request, input, randomBytes(32).toString("base64url"), false);
  }

  private issueWithId(request: AuthRequest, input: SessionIssue, id: string, reuse: boolean): IssuedSession {
    const now = Date.now();
    const common = {
      id,
      userAgent: firstHeader(request.headers["user-agent"]).slice(0, 256),
      now,
      absoluteTtlSeconds: MAX_SESSION_AGE_SECONDS,
    };
    const session = reuse
      ? this.sessions.createOrGet({ ...common, ...input })
      : this.sessions.create({ ...common, ...input });
    return this.issueForSession(session);
  }

  private issueForSession(session: PersistentSession): IssuedSession {
    const now = Date.now();
    const ttlSeconds = Math.max(1, Math.floor(session.expiresAt / 1000) - Math.floor(now / 1000));
    const token = session.role === "share"
      ? createShareSession(this.sessionSecret, ttlSeconds, session.shareId!, session.sessionVersion!, now, session.id)
      : createSession(this.sessionSecret, ttlSeconds, now, session.role, session.id);
    return {
      id: session.id,
      token,
      cookieName: session.role === "share" ? SHARE_SESSION_COOKIE : ADMIN_SESSION_COOKIE,
      cookie: this.cookie(ttlSeconds),
      session,
    };
  }

  resolve(request: AuthRequest, cookies: {
    admin?: string;
    share?: string;
  }): ResolvedSession | null {
    const candidates: Array<{
      token: string | undefined;
      cookieName: typeof ADMIN_SESSION_COOKIE | typeof SHARE_SESSION_COOKIE;
    }> = [
      { token: cookies.admin, cookieName: ADMIN_SESSION_COOKIE },
      { token: cookies.share, cookieName: SHARE_SESSION_COOKIE },
    ];
    for (const candidate of candidates) {
      if (!candidate.token) continue;
      const principal = readSessionPrincipal(candidate.token, this.sessionSecret);
      if (!principal) continue;
      if (candidate.cookieName === ADMIN_SESSION_COOKIE && principal.kind === "share") {
        const migrated = this.migrateLegacy(request, principal, candidate.token, {
          role: "share",
          shareId: principal.shareId,
          sessionVersion: principal.sessionVersion,
        });
        if (migrated) return { ...migrated, clearAdminCookie: true };
        continue;
      }
      if ((candidate.cookieName === ADMIN_SESSION_COOKIE) !== (principal.kind !== "share")) continue;
      const now = Date.now();
      if (principal.sessionId) {
        const resolved = this.sessions.touch(principal.sessionId, now);
        if (!resolved || !this.matchesPrincipal(resolved.session, principal)) continue;
        // A touch can move the idle expiry past the signed token's original
        // expiry. Re-issue immediately so the browser cookie follows the
        // sliding session instead of expiring while the store is still live.
        const refreshCookie = resolved.refreshCookie || Math.floor(resolved.session.expiresAt / 1000) > principal.exp;
        return {
          session: resolved.session,
          ...(refreshCookie ? {
            cookie: this.issueReplacement(resolved.session, now),
          } : {}),
        };
      }
      if (principal.kind === "share") continue;
      const migrated = this.migrateLegacy(request, principal, candidate.token, {
        role: principal.kind === "admin" ? "admin" : "guest",
      });
      if (migrated) return migrated;
    }
    return null;
  }

  revoke(id: string): boolean {
    return this.sessions.revoke(id);
  }

  /** Revoke a session represented by either a current or legacy signed cookie. */
  revokeToken(token: string | undefined): boolean {
    if (!token) return false;
    const principal = readSessionPrincipal(token, this.sessionSecret);
    if (!principal) return false;
    return this.sessions.revoke(principal.sessionId ?? this.legacySessionId(token));
  }

  revokeOthers(currentId: string): number {
    return this.sessions.revokeOthers(currentId);
  }

  revokeByRole(role: PersistentSession["role"], exceptId?: string): number {
    return this.sessions.revokeByRole(role, exceptId);
  }

  hasValidMediaAccessToken(token: string | undefined): boolean {
    return readMediaAccess(token, this.sessionSecret) !== null;
  }

  listDevices(): PersistentSession[] {
    return this.sessions.listActive();
  }

  private matchesPrincipal(
    session: PersistentSession,
    principal: NonNullable<ReturnType<typeof readSessionPrincipal>>,
  ): boolean {
    if (principal.kind === "share") {
      return session.role === "share"
        && session.shareId === principal.shareId
        && session.sessionVersion === principal.sessionVersion;
    }
    return session.role === principal.kind || principal.kind === "legacyGuest" && session.role === "guest";
  }

  private issueReplacement(
    session: PersistentSession,
    now: number,
  ): IssuedSession {
    const ttlSeconds = Math.max(1, Math.floor(session.expiresAt / 1000) - Math.floor(now / 1000));
    const token = session.role === "share"
      ? createShareSession(this.sessionSecret, ttlSeconds, session.shareId!, session.sessionVersion!, now, session.id)
      : createSession(this.sessionSecret, ttlSeconds, now, session.role === "guest" ? "guest" : "admin", session.id);
    const share = session.role === "share";
    return {
      id: session.id,
      token,
      cookieName: share ? SHARE_SESSION_COOKIE : ADMIN_SESSION_COOKIE,
      cookie: this.cookie(ttlSeconds),
      session,
    };
  }

  private cookie(maxAge: number): AuthCookieOptions {
    return {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: this.secureCookies,
      maxAge,
    };
  }

  cookieOptions(): AuthCookieOptions {
    return this.cookie(0);
  }

  private migrateLegacy(
    request: AuthRequest,
    principal: NonNullable<ReturnType<typeof readSessionPrincipal>>,
    token: string,
    input: SessionIssue,
  ): ResolvedSession | null {
    const session = this.issueWithId(request, {
      ...input,
      hardExpiresAt: principal.exp * 1000,
    }, this.legacySessionId(token), true).session;
    const touched = this.sessions.touch(session.id);
    if (!touched) return null;
    return { session: touched.session, cookie: this.issueForSession(touched.session) };
  }

  private legacySessionId(token: string): string {
    return `legacy-${createHash("sha256").update(token).digest("hex")}`;
  }
}

export function createSessionStorePath(dataDirectory: string): string {
  return join(dataDirectory, "auth", "sessions.sqlite");
}

function firstHeader(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? "" : value ?? "";
}
