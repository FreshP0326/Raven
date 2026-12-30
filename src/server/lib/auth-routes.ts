import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AuthService, ADMIN_SESSION_COOKIE, SHARE_SESSION_COOKIE } from "./auth-service.js";
import type { IssuedSession } from "./auth-service.js";
import type { PersistentSession } from "./session-store.js";

// Only direct connections to the server's own private IPv4 address qualify.
function directLanHttp(request: FastifyRequest) {
  const { headers, socket } = request;
  if (request.protocol !== "http" || ["forwarded", "x-forwarded-for", "x-forwarded-proto",
    "x-forwarded-host", "cf-visitor", "cf-connecting-ip"].some(key => key in headers)) return false;
  const local = socket.localAddress?.replace(/^::ffff:/, "");
  const remote = socket.remoteAddress?.replace(/^::ffff:/, "");
  const privateIp = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
  return request.hostname === local && privateIp.test(local ?? "") && privateIp.test(remote ?? "");
}

const SIGNED_MEDIA_PATH_RE = /^\/media\/[^/]+\/(?:thumbnail|preview)(?:\.webp)?$/;
const SIGNED_AVATAR_PATH_RE = /^\/media\/creator-avatar\/[0-9a-fA-F]{64}(?:\.webp)?$/;

function shouldSkipEagerSession(request: FastifyRequest, auth: AuthService): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const rawUrl = request.url;
  const queryIndex = rawUrl.indexOf("?");
  const pathname = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
  if (pathname.startsWith("/assets/")) return true;
  if (queryIndex < 0) return false;
  if (!SIGNED_MEDIA_PATH_RE.test(pathname) && !SIGNED_AVATAR_PATH_RE.test(pathname)) return false;
  const queryString = rawUrl.slice(queryIndex + 1);
  if (!queryString.includes("access=")) return false;
  const params = new URLSearchParams(queryString);
  const deleted = params.get("deleted");
  if (deleted === "1" || deleted === "true") return false;
  return auth.hasValidMediaAccessToken(params.get("access") ?? undefined);
}

/** Installs shared session parsing, renewal, logout, and device management routes. */
export function registerAuthSessionRoutes(app: FastifyInstance, auth: AuthService, allowLanHttp = false): {
  getSession(request: FastifyRequest): PersistentSession | null;
  setCookie(reply: FastifyReply, issued: IssuedSession): void;
} {
  const requestSessions = new WeakMap<FastifyRequest, PersistentSession | null>();
  const requestReplies = new WeakMap<FastifyRequest, FastifyReply>();
  const cookieOptions = (reply: FastifyReply, options = auth.cookieOptions()) =>
    allowLanHttp && options.secure && directLanHttp(reply.request) ? { ...options, secure: false } : options;
  const setCookie = (reply: FastifyReply, issued: IssuedSession): void => {
    // Guest and admin use the same cookie, which takes precedence over a share cookie.
    const current = requestSessions.get(reply.request);
    if (issued.session.role === "share" && current?.role === "guest") {
      auth.revoke(current.id);
      reply.clearCookie(ADMIN_SESSION_COOKIE, cookieOptions(reply));
    }
    reply.setCookie(issued.cookieName, issued.token, cookieOptions(reply, issued.cookie));
  };
  const resolveSession = (request: FastifyRequest, reply?: FastifyReply): PersistentSession | null => {
    if (requestSessions.has(request)) return requestSessions.get(request) ?? null;
    const resolved = auth.resolve(request, {
      admin: request.cookies?.[ADMIN_SESSION_COOKIE],
      share: request.cookies?.[SHARE_SESSION_COOKIE],
    });
    const session = resolved?.session ?? null;
    requestSessions.set(request, session);
    const activeReply = reply ?? requestReplies.get(request);
    if (activeReply && !activeReply.sent) {
      if (resolved?.clearAdminCookie) {
        activeReply.clearCookie(ADMIN_SESSION_COOKIE, cookieOptions(activeReply));
      }
      if (resolved?.cookie) setCookie(activeReply, resolved.cookie);
    }
    return session;
  };

  app.addHook("onRequest", async (request, reply) => {
    requestReplies.set(request, reply);
    if (shouldSkipEagerSession(request, auth)) return;
    resolveSession(request, reply);
  });

  app.post("/api/auth/logout", async (request, reply) => {
    auth.revokeToken(request.cookies?.[ADMIN_SESSION_COOKIE]);
    auth.revokeToken(request.cookies?.[SHARE_SESSION_COOKIE]);
    reply.clearCookie(ADMIN_SESSION_COOKIE, cookieOptions(reply));
    reply.clearCookie(SHARE_SESSION_COOKIE, cookieOptions(reply));
    return { ok: true };
  });

  app.get("/api/auth/sessions", async (request, reply) => {
    const session = resolveSession(request, reply);
    if (!session) return reply.code(401).send({ error: "需要登录" });
    if (session.role !== "admin") return reply.code(403).send({ error: "仅管理员可管理会话" });
    return { currentSessionId: session.id, sessions: auth.listDevices() };
  });

  app.post("/api/auth/sessions/revoke-others", async (request, reply) => {
    const session = resolveSession(request, reply);
    if (!session) return reply.code(401).send({ error: "需要登录" });
    if (session.role !== "admin") return reply.code(403).send({ error: "仅管理员可管理会话" });
    return { revoked: auth.revokeOthers(session.id) };
  });

  app.delete<{ Params: { id: string } }>("/api/auth/sessions/:id", async (request, reply) => {
    const session = resolveSession(request, reply);
    if (!session) return reply.code(401).send({ error: "需要登录" });
    if (session.role !== "admin") return reply.code(403).send({ error: "仅管理员可管理会话" });
    if (!auth.revoke(request.params.id)) return reply.code(404).send({ error: "会话不存在或已撤销" });
    if (request.params.id === session.id) {
      reply.clearCookie(ADMIN_SESSION_COOKIE, cookieOptions(reply));
      reply.clearCookie(SHARE_SESSION_COOKIE, cookieOptions(reply));
    }
    return { ok: true };
  });

  return { getSession: (request) => resolveSession(request), setCookie };
}
