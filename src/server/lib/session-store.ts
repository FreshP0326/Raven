import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

export type PersistentSessionRole = "admin" | "guest" | "share";

export type NewPersistentSession = {
  id: string;
  userAgent: string;
  now?: number;
  absoluteTtlSeconds?: number;
  hardExpiresAt?: number;
} & (
  | { role: "admin" | "guest"; shareId?: never; sessionVersion?: never }
  | { role: "share"; shareId: string; sessionVersion: number }
);

export interface PersistentSession {
  id: string;
  role: PersistentSessionRole;
  shareId: string | null;
  sessionVersion: number | null;
  userAgent: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  absoluteExpiresAt: number;
}

export interface TouchedSession {
  session: PersistentSession;
  refreshCookie: boolean;
}

interface SessionRow {
  id: string;
  role: string;
  share_id: string | null;
  session_version: number | null;
  user_agent: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  absolute_expires_at: number;
  cookie_issued_at: number;
  revoked_at: number | null;
}

const TOUCH_INTERVAL_MS = 60_000;
const COOKIE_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_USER_AGENT_LENGTH = 256;
const SESSION_CACHE_TTL_MS = 5_000;
const SESSION_CACHE_MAX = 512;

/** Stores revocable login metadata outside the replaceable library database. */
export class SessionStore {
  private readonly db: Database.Database;
  private readonly touchIntervalMs: number;
  private readonly cookieRefreshIntervalMs: number;
  private readonly cache = new Map<string, { row: SessionRow; cachedAt: number }>();
  private readonly stmtSelectById: Database.Statement<[string], SessionRow>;
  private readonly stmtInsert: Database.Statement<
    [string, string, string | null, number | null, string, number, number, number, number, number]
  >;
  private readonly stmtInsertOrIgnore: Database.Statement<
    [string, string, string | null, number | null, string, number, number, number, number, number]
  >;
  private readonly stmtPruneExpired: Database.Statement<[number, number]>;
  private readonly stmtUpdateTouch: Database.Statement<[number, number, number, string]>;
  private readonly stmtListActive: Database.Statement<[number, number], SessionRow>;
  private readonly stmtRevokeById: Database.Statement<[number, string]>;
  private readonly stmtRevokeOthers: Database.Statement<[number, string, number, number]>;
  private readonly stmtRevokeByRole: Database.Statement<[number, string, number, number]>;
  private readonly stmtRevokeByRoleExcept: Database.Statement<[number, string, string, number, number]>;

  constructor(
    path: string,
    private readonly idleTtlSeconds: number,
    private readonly maxTtlSeconds = 60 * 60 * 24 * 180,
  ) {
    const idleTtlMs = idleTtlSeconds * 1000;
    const needsPreciseRenewal = idleTtlMs <= TOUCH_INTERVAL_MS * 2;
    this.touchIntervalMs = needsPreciseRenewal
      ? 1
      : Math.max(1, Math.floor(Math.min(TOUCH_INTERVAL_MS, idleTtlMs / 2)));
    this.cookieRefreshIntervalMs = needsPreciseRenewal
      ? 1
      : Math.max(1, Math.floor(Math.min(COOKIE_REFRESH_INTERVAL_MS, idleTtlMs / 2)));
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS auth_sessions (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK (role IN ('admin', 'guest', 'share')),
        share_id TEXT,
        session_version INTEGER,
        user_agent TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        absolute_expires_at INTEGER NOT NULL,
        cookie_issued_at INTEGER NOT NULL,
        revoked_at INTEGER,
        CHECK (
          (role = 'share' AND share_id IS NOT NULL AND session_version IS NOT NULL)
          OR (role != 'share' AND share_id IS NULL AND session_version IS NULL)
        )
      );
      CREATE INDEX IF NOT EXISTS auth_sessions_active_idx
        ON auth_sessions (expires_at, absolute_expires_at, revoked_at);
    `);
    this.stmtSelectById = this.db.prepare("SELECT * FROM auth_sessions WHERE id = ?");
    this.stmtInsert = this.db.prepare(`
      INSERT INTO auth_sessions (
        id, role, share_id, session_version, user_agent,
        created_at, last_seen_at, expires_at, absolute_expires_at, cookie_issued_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.stmtInsertOrIgnore = this.db.prepare(`
      INSERT OR IGNORE INTO auth_sessions (
        id, role, share_id, session_version, user_agent,
        created_at, last_seen_at, expires_at, absolute_expires_at, cookie_issued_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.stmtPruneExpired = this.db.prepare(`
      DELETE FROM auth_sessions
      WHERE absolute_expires_at <= ?
        OR (id NOT LIKE 'legacy-%' AND revoked_at IS NULL AND expires_at <= ?)
    `);
    this.stmtUpdateTouch = this.db.prepare(`
      UPDATE auth_sessions
      SET last_seen_at = ?, expires_at = ?, cookie_issued_at = ?
      WHERE id = ?
    `);
    this.stmtListActive = this.db.prepare(`
      SELECT * FROM auth_sessions
      WHERE role IN ('admin', 'guest')
        AND revoked_at IS NULL
        AND expires_at > ?
        AND absolute_expires_at > ?
      ORDER BY last_seen_at DESC
    `);
    this.stmtRevokeById = this.db.prepare(`
      UPDATE auth_sessions SET revoked_at = ?
      WHERE id = ? AND revoked_at IS NULL
    `);
    this.stmtRevokeOthers = this.db.prepare(`
      UPDATE auth_sessions SET revoked_at = ?
      WHERE id != ?
        AND role IN ('admin', 'guest')
        AND revoked_at IS NULL
        AND expires_at > ?
        AND absolute_expires_at > ?
    `);
    this.stmtRevokeByRole = this.db.prepare(`
      UPDATE auth_sessions SET revoked_at = ?
      WHERE role = ?
        AND revoked_at IS NULL
        AND expires_at > ?
        AND absolute_expires_at > ?
    `);
    this.stmtRevokeByRoleExcept = this.db.prepare(`
      UPDATE auth_sessions SET revoked_at = ?
      WHERE role = ? AND id != ?
        AND revoked_at IS NULL
        AND expires_at > ?
        AND absolute_expires_at > ?
    `);
  }

  private setCache(row: SessionRow, cachedAt: number): void {
    this.cache.delete(row.id);
    if (this.cache.size >= SESSION_CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(row.id, { row, cachedAt });
  }

  create(input: NewPersistentSession): PersistentSession {
    return this.insert(input, false);
  }

  /** Return an existing migrated session instead of creating a duplicate device. */
  createOrGet(input: NewPersistentSession): PersistentSession {
    const existing = this.stmtSelectById.get(input.id);
    if (existing) return this.assertCompatible(existing, input);
    return this.insert(input, true);
  }

  private insert(input: NewPersistentSession, ignoreConflict: boolean): PersistentSession {
    const now = input.now ?? Date.now();
    const absoluteTtlSeconds = Math.min(input.absoluteTtlSeconds ?? this.maxTtlSeconds, this.maxTtlSeconds);
    const absoluteExpiresAt = Math.min(
      now + absoluteTtlSeconds * 1000,
      input.hardExpiresAt ?? Number.POSITIVE_INFINITY,
    );
    const expiresAt = Math.min(now + this.idleTtlSeconds * 1000, absoluteExpiresAt);

    if (!input.id || !Number.isFinite(absoluteExpiresAt) || expiresAt <= now) {
      throw new Error("Session expiry must be in the future");
    }
    if (input.role === "share" && (!input.shareId || !Number.isInteger(input.sessionVersion) || input.sessionVersion < 1)) {
      throw new Error("Share sessions need a valid share identity");
    }

    const userAgent = input.userAgent.slice(0, MAX_USER_AGENT_LENGTH);
    const shareId = input.role === "share" ? input.shareId : null;
    const sessionVersion = input.role === "share" ? input.sessionVersion : null;
    const insertResult = (ignoreConflict ? this.stmtInsertOrIgnore : this.stmtInsert).run(
      input.id,
      input.role,
      shareId,
      sessionVersion,
      userAgent,
      now,
      now,
      expiresAt,
      absoluteExpiresAt,
      now,
    );

    if (ignoreConflict && insertResult.changes === 0) {
      const existing = this.stmtSelectById.get(input.id);
      if (existing) return this.assertCompatible(existing, input);
    }

    this.stmtPruneExpired.run(now, now);
    for (const [key, entry] of this.cache) {
      if (
        entry.row.absolute_expires_at <= now ||
        (!key.startsWith("legacy-") && entry.row.revoked_at === null && entry.row.expires_at <= now)
      ) {
        this.cache.delete(key);
      }
    }
    this.setCache(
      {
        id: input.id,
        role: input.role,
        share_id: shareId,
        session_version: sessionVersion,
        user_agent: userAgent,
        created_at: now,
        last_seen_at: now,
        expires_at: expiresAt,
        absolute_expires_at: absoluteExpiresAt,
        cookie_issued_at: now,
        revoked_at: null,
      },
      now,
    );

    return {
      id: input.id,
      role: input.role,
      shareId,
      sessionVersion,
      userAgent,
      createdAt: now,
      lastSeenAt: now,
      expiresAt,
      absoluteExpiresAt,
    };
  }

  private assertCompatible(row: SessionRow, input: NewPersistentSession): PersistentSession {
    const expectedShareId = input.role === "share" ? input.shareId : null;
    const expectedSessionVersion = input.role === "share" ? input.sessionVersion : null;
    if (row.role !== input.role || row.share_id !== expectedShareId || row.session_version !== expectedSessionVersion) {
      throw new Error("Session identity collision");
    }
    return this.toSession(row);
  }

  touch(id: string, now = Date.now()): TouchedSession | null {
    const cached = this.cache.get(id);
    const cacheFresh = Boolean(cached && cached.cachedAt <= now && now - cached.cachedAt < SESSION_CACHE_TTL_MS);
    const row = cacheFresh ? cached!.row : this.stmtSelectById.get(id);
    if (!row || row.revoked_at !== null || row.expires_at <= now || row.absolute_expires_at <= now) {
      this.cache.delete(id);
      return null;
    }
    if (row.role !== "admin" && row.role !== "guest" && row.role !== "share") {
      throw new Error(`Unknown persisted session role: ${row.role}`);
    }

    const lastSeenAt = now - row.last_seen_at >= this.touchIntervalMs ? now : row.last_seen_at;
    const expiresAt = lastSeenAt === now
      ? Math.min(now + this.idleTtlSeconds * 1000, row.absolute_expires_at)
      : row.expires_at;
    const refreshCookie = now - row.cookie_issued_at >= this.cookieRefreshIntervalMs;
    if (lastSeenAt !== row.last_seen_at || refreshCookie) {
      const nextCookieIssuedAt = refreshCookie ? now : row.cookie_issued_at;
      this.stmtUpdateTouch.run(lastSeenAt, expiresAt, nextCookieIssuedAt, id);
      this.setCache({ ...row, last_seen_at: lastSeenAt, expires_at: expiresAt, cookie_issued_at: nextCookieIssuedAt }, now);
    } else if (!cacheFresh) {
      this.setCache(row, now);
    }

    return {
      session: {
        id: row.id,
        role: row.role,
        shareId: row.share_id,
        sessionVersion: row.session_version,
        userAgent: row.user_agent,
        createdAt: row.created_at,
        lastSeenAt,
        expiresAt,
        absoluteExpiresAt: row.absolute_expires_at,
      },
      refreshCookie,
    };
  }

  listActive(now = Date.now()): PersistentSession[] {
    const rows = this.stmtListActive.all(now, now);
    return rows.map((row) => this.toSession(row));
  }

  revoke(id: string, now = Date.now()): boolean {
    this.cache.delete(id);
    return this.stmtRevokeById.run(now, id).changes > 0;
  }

  revokeOthers(currentId: string, now = Date.now()): number {
    for (const [key, entry] of this.cache) {
      if (key !== currentId && (entry.row.role === "admin" || entry.row.role === "guest")) {
        this.cache.delete(key);
      }
    }
    return this.stmtRevokeOthers.run(now, currentId, now, now).changes;
  }

  revokeByRole(role: PersistentSessionRole, exceptId?: string, now = Date.now()): number {
    for (const [key, entry] of this.cache) {
      if (entry.row.role === role && key !== exceptId) {
        this.cache.delete(key);
      }
    }
    if (exceptId) {
      return this.stmtRevokeByRoleExcept.run(now, role, exceptId, now, now).changes;
    }
    return this.stmtRevokeByRole.run(now, role, now, now).changes;
  }

  close(): void {
    this.cache.clear();
    this.db.close();
  }

  private toSession(row: SessionRow): PersistentSession {
    if (row.role !== "admin" && row.role !== "guest" && row.role !== "share") {
      throw new Error(`Unknown persisted session role: ${row.role}`);
    }
    return {
      id: row.id,
      role: row.role,
      shareId: row.share_id,
      sessionVersion: row.session_version,
      userAgent: row.user_agent,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      expiresAt: row.expires_at,
      absoluteExpiresAt: row.absolute_expires_at,
    };
  }
}
