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

/** Stores revocable login metadata outside the replaceable library database. */
export class SessionStore {
  private readonly db: Database.Database;
  private readonly touchIntervalMs: number;
  private readonly cookieRefreshIntervalMs: number;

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
  }

  create(input: NewPersistentSession): PersistentSession {
    return this.insert(input, false);
  }

  /** Return an existing migrated session instead of creating a duplicate device. */
  createOrGet(input: NewPersistentSession): PersistentSession {
    const existing = this.db.prepare("SELECT * FROM auth_sessions WHERE id = ?").get(input.id) as SessionRow | undefined;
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

    const insertResult = this.db.prepare(`
      ${ignoreConflict ? "INSERT OR IGNORE" : "INSERT"} INTO auth_sessions (
        id, role, share_id, session_version, user_agent,
        created_at, last_seen_at, expires_at, absolute_expires_at, cookie_issued_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.role,
      input.role === "share" ? input.shareId : null,
      input.role === "share" ? input.sessionVersion : null,
      input.userAgent.slice(0, MAX_USER_AGENT_LENGTH),
      now,
      now,
      expiresAt,
      absoluteExpiresAt,
      now,
    );

    if (ignoreConflict && insertResult.changes === 0) {
      const existing = this.db.prepare("SELECT * FROM auth_sessions WHERE id = ?").get(input.id) as SessionRow | undefined;
      if (existing) return this.assertCompatible(existing, input);
    }

    this.db.prepare(`
      DELETE FROM auth_sessions
      WHERE absolute_expires_at <= ?
        OR (id NOT LIKE 'legacy-%' AND revoked_at IS NULL AND expires_at <= ?)
    `).run(now, now);

    return {
      id: input.id,
      role: input.role,
      shareId: input.role === "share" ? input.shareId : null,
      sessionVersion: input.role === "share" ? input.sessionVersion : null,
      userAgent: input.userAgent.slice(0, MAX_USER_AGENT_LENGTH),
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
    const row = this.db.prepare("SELECT * FROM auth_sessions WHERE id = ?").get(id) as SessionRow | undefined;
    if (!row || row.revoked_at !== null || row.expires_at <= now || row.absolute_expires_at <= now) return null;
    if (row.role !== "admin" && row.role !== "guest" && row.role !== "share") {
      throw new Error(`Unknown persisted session role: ${row.role}`);
    }

    const lastSeenAt = now - row.last_seen_at >= this.touchIntervalMs ? now : row.last_seen_at;
    const expiresAt = lastSeenAt === now
      ? Math.min(now + this.idleTtlSeconds * 1000, row.absolute_expires_at)
      : row.expires_at;
    const refreshCookie = now - row.cookie_issued_at >= this.cookieRefreshIntervalMs;
    if (lastSeenAt !== row.last_seen_at || refreshCookie) {
      this.db.prepare(`
        UPDATE auth_sessions
        SET last_seen_at = ?, expires_at = ?, cookie_issued_at = ?
        WHERE id = ?
      `).run(lastSeenAt, expiresAt, refreshCookie ? now : row.cookie_issued_at, id);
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
    const rows = this.db.prepare(`
      SELECT * FROM auth_sessions
      WHERE role IN ('admin', 'guest')
        AND revoked_at IS NULL
        AND expires_at > ?
        AND absolute_expires_at > ?
      ORDER BY last_seen_at DESC
    `).all(now, now) as SessionRow[];
    return rows.map((row) => this.toSession(row));
  }

  revoke(id: string, now = Date.now()): boolean {
    return this.db.prepare(`
      UPDATE auth_sessions SET revoked_at = ?
      WHERE id = ? AND revoked_at IS NULL
    `).run(now, id).changes > 0;
  }

  revokeOthers(currentId: string, now = Date.now()): number {
    return this.db.prepare(`
      UPDATE auth_sessions SET revoked_at = ?
      WHERE id != ?
        AND role IN ('admin', 'guest')
        AND revoked_at IS NULL
        AND expires_at > ?
        AND absolute_expires_at > ?
    `).run(now, currentId, now, now).changes;
  }

  revokeByRole(role: PersistentSessionRole, exceptId?: string, now = Date.now()): number {
    if (exceptId) {
      return this.db.prepare(`
        UPDATE auth_sessions SET revoked_at = ?
        WHERE role = ? AND id != ?
          AND revoked_at IS NULL
          AND expires_at > ?
          AND absolute_expires_at > ?
      `).run(now, role, exceptId, now, now).changes;
    }
    return this.db.prepare(`
      UPDATE auth_sessions SET revoked_at = ?
      WHERE role = ?
        AND revoked_at IS NULL
        AND expires_at > ?
        AND absolute_expires_at > ?
    `).run(now, role, now, now).changes;
  }

  close(): void {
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
