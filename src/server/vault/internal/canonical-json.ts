import { createHash } from "node:crypto";

/**
 * Frozen deterministic Canonical JSON serializer for Vault-V1 durable control files.
 * Rules:
 * - Object keys sorted strictly by UTF-16 code unit order (Array.prototype.sort default).
 * - Undefined object properties are omitted (matching JSON.stringify semantics).
 * - Compact UTF-8 output with zero insignificant whitespace.
 * - Non-finite numbers throw immediately (never silently coerced to null).
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "boolean") return value ? "true" : "false";
  if (kind === "string") return JSON.stringify(value);
  if (kind === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Canonical JSON does not allow non-finite number: ${String(value)}`);
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((entry) => (entry === undefined ? "null" : canonicalJsonStringify(entry)));
    return `[${items.join(",")}]`;
  }
  if (kind === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(record[k])}`);
    return `{${pairs.join(",")}}`;
  }
  throw new TypeError(`Unsupported value type in canonical JSON: ${kind}`);
}

export function computeEnvelopeSha256(doc: Record<string, unknown>): string {
  const withoutSha: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(doc)) {
    if (key !== "sha256" && val !== undefined) {
      withoutSha[key] = val;
    }
  }
  const canonical = canonicalJsonStringify(withoutSha);
  return createHash("sha256").update(Buffer.from(canonical, "utf8")).digest("hex");
}

export function signEnvelope<T extends object>(doc: Omit<T, "sha256">): T & { sha256: string } {
  const sha256 = computeEnvelopeSha256(doc as Record<string, unknown>);
  return { ...(doc as T), sha256 };
}

export function verifyEnvelopeSha256(doc: unknown): doc is Record<string, unknown> & { sha256: string } {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false;
  const record = doc as Record<string, unknown>;
  if (typeof record.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(record.sha256)) return false;
  try {
    return computeEnvelopeSha256(record) === record.sha256;
  } catch {
    return false;
  }
}
