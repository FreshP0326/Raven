export interface SourceProvenance {
  author: string;
  sourceType: string;
  license: string;
  restrictions: string;
  collectedAt: string;
}

export const emptySourceProvenance: SourceProvenance = {
  author: "",
  sourceType: "",
  license: "",
  restrictions: "",
  collectedAt: "",
};

export function decodeProvenance(value: unknown): SourceProvenance {
  if (typeof value !== "string") return parseSourceProvenance(value);
  try { return parseSourceProvenance(JSON.parse(value)); }
  catch { return { ...emptySourceProvenance }; }
}

export function parseSourceProvenance(value: unknown): SourceProvenance {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...emptySourceProvenance };
  const read = (key: keyof SourceProvenance, limit: number) => {
    const field: unknown = Reflect.get(value, key);
    return typeof field === "string" ? Array.from(field.trim()).slice(0, limit).join("") : "";
  };
  const date = read("collectedAt", 10);
  return {
    author: read("author", 300), sourceType: read("sourceType", 80), license: read("license", 160),
    restrictions: read("restrictions", 2000),
    collectedAt: /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date) ? date : "",
  };
}

export type SourceEdit = { sourceUrl?: string; provenance?: SourceProvenance; strategy?: "fill" | "overwrite" };

export function validSource(value: string) {
  if (!/^https?:\/\//i.test(value) || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch { return false; }
}

export function validEdit(edit: { sourceUrl?: unknown; provenance?: unknown; strategy?: unknown }) {
  if (edit.sourceUrl !== undefined && (typeof edit.sourceUrl !== "string" ||
      (edit.sourceUrl.trim() && !validSource(edit.sourceUrl.trim())))) return false;
  if (edit.strategy !== undefined && edit.strategy !== "fill" && edit.strategy !== "overwrite") return false;
  const input = edit.provenance;
  if (input === undefined) return true;
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const clean = parseSourceProvenance(input);
  return Object.entries(clean).every(([key, value]) => {
    const raw: unknown = Reflect.get(input, key);
    return typeof raw === "string" && raw.trim() === value;
  });
}

// Merge against the authoritative record inside the library write lock.
export function mergeSource(url: string, stored: unknown, patch: SourceEdit) {
  const original = decodeProvenance(stored);
  const provenance = { ...original };
  const accept = (before: string, next?: string) => {
    if (next === undefined || (patch.strategy && (!next.trim() || (patch.strategy === "fill" && before.trim())))) return before;
    return next.trim();
  };
  const sourceUrl = accept(url, patch.sourceUrl);
  for (const key of Object.keys(original) as (keyof SourceProvenance)[]) {
    if (key === "sourceType" && patch.strategy === "fill" && url && patch.sourceUrl && url !== patch.sourceUrl) continue;
    provenance[key] = accept(original[key], patch.provenance?.[key]);
  }
  return { sourceUrl, provenance, changed: sourceUrl !== url || JSON.stringify(original) !== JSON.stringify(provenance) };
}
