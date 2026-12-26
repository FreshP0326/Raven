export interface CursorPayload {
  value: string | number;
  id: string;
  phase?: 0 | 1;
  seed?: number;
}

export function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string | undefined): CursorPayload | null {
  if (!cursor) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const value = Reflect.get(parsed, "value");
    const id = Reflect.get(parsed, "id");
    if ((typeof value !== "string" && typeof value !== "number") || typeof id !== "string") return null;
    const phase = Reflect.get(parsed, "phase");
    const seed = Reflect.get(parsed, "seed");
    const result: CursorPayload = { value, id };
    if (phase === 0 || phase === 1) result.phase = phase;
    if (typeof seed === "number" && Number.isInteger(seed)) result.seed = seed;
    return result;
  } catch {
    return null;
  }
}
