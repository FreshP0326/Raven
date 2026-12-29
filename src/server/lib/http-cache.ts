import { createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";

export interface CachedJsonEntry {
  key: string;
  etag: string;
  body: string;
}

export function makeWeakEtag(namespace: string, key: string): string {
  const digest = createHash("sha256")
    .update(`${namespace}\0${key}`)
    .digest("base64url")
    .slice(0, 24);
  return `W/"${digest}"`;
}

function stripWeakPrefix(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith("W/") || trimmed.startsWith("w/") ? trimmed.slice(2).trim() : trimmed;
}

export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  const target = stripWeakPrefix(etag);
  for (const part of raw.split(",")) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (candidate === "*") return true;
    if (stripWeakPrefix(candidate) === target) return true;
  }
  return false;
}

export class RevisionJsonCache {
  private readonly entries = new Map<string, CachedJsonEntry>();
  private readonly inFlight = new Map<string, Promise<CachedJsonEntry>>();

  constructor(private readonly maxEntries = 32) {}

  get(slot: string, key: string): CachedJsonEntry | undefined {
    const hit = this.entries.get(slot);
    if (!hit || hit.key !== key) return undefined;
    this.entries.delete(slot);
    this.entries.set(slot, hit);
    return hit;
  }

  async getOrBuild(
    slot: string,
    namespace: string,
    key: string,
    compute: () => Promise<unknown>,
  ): Promise<CachedJsonEntry> {
    const hit = this.get(slot, key);
    if (hit) return hit;

    const flightKey = `${slot}\0${key}`;
    const existing = this.inFlight.get(flightKey);
    if (existing) return existing;

    const etag = makeWeakEtag(namespace, key);
    const promise = compute()
      .then((value): CachedJsonEntry => {
        const entry: CachedJsonEntry = { key, etag, body: JSON.stringify(value) };
        this.entries.delete(slot);
        if (this.entries.size >= this.maxEntries) {
          const oldest = this.entries.keys().next().value;
          if (oldest !== undefined) this.entries.delete(oldest);
        }
        this.entries.set(slot, entry);
        return entry;
      })
      .finally(() => {
        if (this.inFlight.get(flightKey) === promise) {
          this.inFlight.delete(flightKey);
        }
      });
    this.inFlight.set(flightKey, promise);
    return promise;
  }

  clear(): void {
    this.entries.clear();
  }
}

export async function sendCachedJson(
  request: FastifyRequest,
  reply: FastifyReply,
  cache: RevisionJsonCache,
  slot: string,
  namespace: string,
  key: string,
  compute: () => Promise<unknown>,
): Promise<FastifyReply> {
  const etag = makeWeakEtag(namespace, key);
  reply.header("ETag", etag);
  reply.header("Vary", "Cookie, Accept-Encoding");
  reply.header("Cache-Control", "private, no-cache");
  if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
    return reply.code(304).send();
  }
  const entry = await cache.getOrBuild(slot, namespace, key, compute);
  return reply.type("application/json; charset=utf-8").send(entry.body);
}
