const units = ["B", "KB", "MB", "GB", "TB"];

// Keep compact metadata, storage totals and reclaimed-space precision distinct.
export function formatBytes(bytes: number, style: "metadata" | "storage" | "progress" = "metadata"): string {
  if (!Number.isFinite(bytes) || bytes < 1) return style === "metadata" ? "" : "0 B";
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  let digits = unit > 1 ? 1 : 0;
  if (style === "storage" && unit > 0) digits = 1;
  if (style === "progress" && unit > 0) digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return value.toFixed(digits) + " " + units[unit];
}

const mediaDate = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});

export function formatDate(value: number | null, source: "media" | "index"): string {
  const missing = source === "media" ? "—" : "尚无记录";
  if (!value) return missing;
  const date = new Date(source === "media" && value < 1_000_000_000_000 ? value * 1000 : value);
  if (Number.isNaN(date.getTime())) return missing;
  return source === "media" ? mediaDate.format(date) : date.toLocaleString("zh-CN", { hour12: false });
}
