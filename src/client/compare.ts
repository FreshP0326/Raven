export type CompareLayout = "columns" | "rows" | "curtain";
export type Slot = 0 | 1;
export interface Viewport { width: number; height: number }

// Position is a fraction of the scaled image, so it survives a pane resize or layout change.
export interface Camera { scale: number; x: number; y: number }
export const fit: Camera = { scale: 1, x: 0, y: 0 };

export function geometry(image: Viewport, pane: Viewport, camera: Camera) {
  const w = image.width || pane.width;
  const h = image.height || pane.height;
  const ratio = Math.min(1, pane.width / w, pane.height / h);
  const width = w * ratio;
  const height = h * ratio;
  const scale = camera.scale;
  const limit = (fraction: number, size: number, viewport: number) => {
    const edge = Math.max(0, (size * scale - viewport) / 2);
    return Math.max(-edge, Math.min(edge, fraction * size * scale));
  };
  return {
    width, height, ratio, scale,
    x: limit(camera.x, width, pane.width),
    y: limit(camera.y, height, pane.height),
  };
}

export type Geometry = ReturnType<typeof geometry>;

export function moveCamera(g: Geometry, dx: number, dy: number): Camera {
  return { scale: g.scale, x: (g.x + dx) / (g.width * g.scale), y: (g.y + dy) / (g.height * g.scale) };
}

export function zoomCamera(g: Geometry, target: number, x = 0, y = 0): Camera {
  const scale = Math.min(Math.max(8, 2 / g.ratio), Math.max(1, target));
  if (scale === 1) return fit;
  const factor = scale / g.scale;
  return moveCamera({ ...g, scale, x: x + (g.x - x) * factor, y: y + (g.y - y) * factor }, 0, 0);
}

export function swapCompareItems<T>(items: readonly T[], a: number, b: number) {
  const next = [...items];
  [next[a], next[b]] = [next[b], next[a]];
  return next;
}

export function keepSlot<T>(items: readonly T[], slot: Slot) {
  if (items.length <= 2) return [items[slot]];
  const next = items.slice(0, 2);
  next[1 - slot] = items[2];
  return next.concat(items.slice(3));
}

export function sourceName(url: string) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    if (/(^|\.)pixiv\.net$/.test(host)) return "Pixiv";
    if (host === "danbooru.donmai.us") return "Danbooru";
    return host || "未知";
  } catch {
    return "未知";
  }
}
