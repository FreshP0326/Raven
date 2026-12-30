export interface LayoutSourceItem {
  aspectRatio?: number;
  width?: number;
  height?: number;
}

export interface LayoutTile {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Layout {
  tiles: LayoutTile[];
  height: number;
  tallest: number;
}

export type LayoutMode = "waterfall" | "adaptive" | "grid" | "list";

export interface IncrementalLayoutState {
  layout: Layout;
  mode: LayoutMode;
  containerWidth: number;
  gap: number;
  padding: number;
  targetSize: number;
  minColumns: number;
  maxItemsPerRow: number;
  footerHeight: number;
  itemCount: number;
  firstItem: LayoutSourceItem | undefined;
  lastItem: LayoutSourceItem | undefined;
  columnHeights?: number[];
  columnCount?: number;
  columnWidth?: number;
  lastRowStart?: number;
  lastRowY?: number;
  prefixTallest?: number;
  tileSize?: number;
  tileHeight?: number;
}

interface LayoutOptions {
  preserveRatio?: boolean;
  gap?: number;
  padding?: number;
  targetSize?: number;
  minColumns?: number;
  maxItemsPerRow?: number;
  footerHeight?: number;
}

const MIN_ASPECT_RATIO = 0.2;
const MAX_ASPECT_RATIO = 5;

function itemAspectRatio(item: LayoutSourceItem, preserveRatio = false): number {
  const measured = item.aspectRatio || (item.width && item.height ? item.width / item.height : 1);
  if (!Number.isFinite(measured) || measured <= 0) return 1;
  return preserveRatio ? measured : Math.min(MAX_ASPECT_RATIO, Math.max(MIN_ASPECT_RATIO, measured));
}

function normalizeOptions(mode: LayoutMode, options: LayoutOptions) {
  return {
    gap: options.gap ?? 6,
    padding: options.padding ?? 12,
    targetSize: options.targetSize ?? (mode === "waterfall" ? 196 : mode === "adaptive" ? 220 : 200),
    minColumns: options.minColumns ?? 1,
    maxItemsPerRow: options.maxItemsPerRow ?? 6,
    footerHeight: Math.max(0, options.footerHeight ?? 0),
  };
}

function layoutWaterfallRange(
  items: readonly LayoutSourceItem[],
  startIndex: number,
  tiles: LayoutTile[],
  columnHeights: number[],
  columnCount: number,
  columnWidth: number,
  gap: number,
  padding: number,
  footerHeight: number,
  initialTallest: number,
  preserveRatio = false,
): { height: number; tallest: number } {
  let tallest = initialTallest;
  for (let index = startIndex; index < items.length; index += 1) {
    let column = 0;
    for (let candidate = 1; candidate < columnCount; candidate += 1) {
      if (columnHeights[candidate] < columnHeights[column]) column = candidate;
    }

    const height = columnWidth / itemAspectRatio(items[index], preserveRatio) + footerHeight;
    if (height > tallest) tallest = height;
    const tile: LayoutTile = {
      index,
      x: padding + column * (columnWidth + gap),
      y: columnHeights[column],
      width: columnWidth,
      height,
    };
    tiles.push(tile);
    columnHeights[column] = tile.y + tile.height + gap;
  }

  let contentBottom = padding;
  if (items.length > 0) {
    contentBottom = -Infinity;
    for (let c = 0; c < columnCount; c += 1) {
      if (columnHeights[c] > contentBottom) contentBottom = columnHeights[c];
    }
    contentBottom -= gap;
  }
  return {
    height: contentBottom + padding,
    tallest,
  };
}

// 瀑布流布局 (Masonry/Waterfall)
export function buildWaterfallLayout(
  items: readonly LayoutSourceItem[],
  containerWidth: number,
  options: LayoutOptions = {},
): Layout {
  const { gap, padding, targetSize, minColumns, footerHeight } = normalizeOptions("waterfall", options);
  const availableWidth = Math.max(0, containerWidth - padding * 2);

  if (availableWidth <= 0 || items.length === 0) {
    return { tiles: [], height: 0, tallest: 0 };
  }

  const fittingColumns = Math.max(1, Math.floor((availableWidth + gap) / (targetSize + gap)));
  const columnCount = Math.max(minColumns, fittingColumns);
  const columnWidth = (availableWidth - gap * (columnCount - 1)) / columnCount;
  const columnHeights = Array.from({ length: columnCount }, () => padding);
  const tiles: LayoutTile[] = [];
  const { height, tallest } = layoutWaterfallRange(
    items,
    0,
    tiles,
    columnHeights,
    columnCount,
    columnWidth,
    gap,
    padding,
    footerHeight,
    0,
    options.preserveRatio,
  );
  return { tiles, height, tallest };
}

function layoutAdaptiveRange(
  items: readonly LayoutSourceItem[],
  startRow: number,
  startY: number,
  tiles: LayoutTile[],
  availableWidth: number,
  gap: number,
  padding: number,
  targetRowHeight: number,
  maxItemsPerRow: number,
  footerHeight: number,
  initialTallest: number,
): { height: number; tallest: number; lastRowStart: number; lastRowY: number; prefixTallest: number } {
  let currentY = startY;
  let rowStart = startRow;
  let lastRowStart = startRow;
  let lastRowY = startY;
  let prefixTallest = initialTallest;
  let tallest = initialTallest;

  while (rowStart < items.length) {
    lastRowStart = rowStart;
    lastRowY = currentY;
    prefixTallest = tallest;

    // 计算当前行可以放多少张图片
    let rowWidth = 0;
    let rowEnd = rowStart;

    while (rowEnd < items.length) {
      const scaledWidth = targetRowHeight * itemAspectRatio(items[rowEnd]);
      const potentialWidth = rowWidth + scaledWidth + (rowEnd > rowStart ? gap : 0);

      if (potentialWidth > availableWidth && rowEnd > rowStart) {
        break;
      }

      rowWidth = potentialWidth;
      rowEnd++;

      if (rowEnd - rowStart >= maxItemsPerRow) break;
    }

    // 计算缩放比例使行宽度刚好填满
    const rowItemCount = rowEnd - rowStart;
    const totalGaps = (rowItemCount - 1) * gap;
    const actualRowWidth = availableWidth - totalGaps;

    let sumAspectRatios = 0;
    for (let i = rowStart; i < rowEnd; i++) {
      sumAspectRatios += itemAspectRatio(items[i]);
    }

    const rowHeight = actualRowWidth / sumAspectRatios;

    // 最后一行特殊处理：如果是最后一行且图片很少，使用目标高度
    const isLastRow = rowEnd === items.length;
    const finalRowHeight = isLastRow && rowItemCount <= 2 ? Math.min(rowHeight, targetRowHeight) : rowHeight;
    const tileHeight = finalRowHeight + footerHeight;
    if (tileHeight > tallest) tallest = tileHeight;

    // 布局这一行的图片
    let currentX = padding;
    for (let i = rowStart; i < rowEnd; i++) {
      const tileWidth = finalRowHeight * itemAspectRatio(items[i]);
      tiles.push({
        index: i,
        x: currentX,
        y: currentY,
        width: tileWidth,
        height: tileHeight,
      });
      currentX += tileWidth + gap;
    }

    currentY += tileHeight + gap;
    rowStart = rowEnd;
  }

  return {
    height: currentY - gap + padding,
    tallest,
    lastRowStart,
    lastRowY,
    prefixTallest,
  };
}

// 自适应布局 (Adaptive - 类似 Google Photos)
export function buildAdaptiveLayout(
  items: readonly LayoutSourceItem[],
  containerWidth: number,
  options: LayoutOptions = {},
): Layout {
  const { gap, padding, targetSize, maxItemsPerRow, footerHeight } = normalizeOptions("adaptive", options);
  const availableWidth = Math.max(0, containerWidth - padding * 2);

  if (availableWidth <= 0 || items.length === 0) {
    return { tiles: [], height: 0, tallest: 0 };
  }

  const tiles: LayoutTile[] = [];
  const { height, tallest } = layoutAdaptiveRange(
    items,
    0,
    padding,
    tiles,
    availableWidth,
    gap,
    padding,
    targetSize,
    maxItemsPerRow,
    footerHeight,
    0,
  );
  return { tiles, height, tallest };
}

// 网格布局 (Grid - 固定尺寸)
export function buildGridLayout(
  items: readonly LayoutSourceItem[],
  containerWidth: number,
  options: LayoutOptions = {},
): Layout {
  const { gap, padding, targetSize, minColumns, footerHeight } = normalizeOptions("grid", options);
  const availableWidth = Math.max(0, containerWidth - padding * 2);

  if (availableWidth <= 0 || items.length === 0) {
    return { tiles: [], height: 0, tallest: 0 };
  }

  const fittingColumns = Math.max(1, Math.floor((availableWidth + gap) / (targetSize + gap)));
  const columnCount = Math.max(minColumns, fittingColumns);
  const tileSize = (availableWidth - gap * (columnCount - 1)) / columnCount;
  const tileHeight = tileSize + footerHeight;

  const tiles: LayoutTile[] = new Array(items.length);
  for (let index = 0; index < items.length; index += 1) {
    const column = index % columnCount;
    const row = Math.floor(index / columnCount);
    tiles[index] = {
      index,
      x: padding + column * (tileSize + gap),
      y: padding + row * (tileHeight + gap),
      width: tileSize,
      height: tileHeight,
    };
  }

  const rowCount = Math.ceil(items.length / columnCount);
  const height = padding + rowCount * tileHeight + (rowCount - 1) * gap + padding;

  return {
    tiles,
    height,
    tallest: tileHeight,
  };
}

// 列表布局 (List - 缩略图 + 信息)
export function buildListLayout(
  items: readonly LayoutSourceItem[],
  containerWidth: number,
  options: LayoutOptions = {},
): Layout {
  const { gap, padding } = normalizeOptions("list", options);
  const rowHeight = 80;
  const availableWidth = Math.max(0, containerWidth - padding * 2);

  if (availableWidth <= 0 || items.length === 0) {
    return { tiles: [], height: 0, tallest: 0 };
  }

  const tiles: LayoutTile[] = new Array(items.length);
  for (let index = 0; index < items.length; index += 1) {
    tiles[index] = {
      index,
      x: padding,
      y: padding + index * (rowHeight + gap),
      width: availableWidth,
      height: rowHeight,
    };
  }

  const height = padding + items.length * (rowHeight + gap) - gap + padding;

  return {
    tiles,
    height,
    tallest: rowHeight,
  };
}

export function buildIncrementalLayout(
  mode: LayoutMode,
  items: readonly LayoutSourceItem[],
  containerWidth: number,
  options: LayoutOptions,
  previous: IncrementalLayoutState | null,
): IncrementalLayoutState {
  const opts = normalizeOptions(mode, options);
  const availableWidth = Math.max(0, containerWidth - opts.padding * 2);

  if (availableWidth <= 0 || items.length === 0) {
    return {
      layout: { tiles: [], height: 0, tallest: 0 },
      mode,
      containerWidth,
      ...opts,
      itemCount: items.length,
      firstItem: items[0],
      lastItem: items[items.length - 1],
    };
  }

  const canReuse =
    previous !== null &&
    previous.mode === mode &&
    previous.containerWidth === containerWidth &&
    previous.gap === opts.gap &&
    previous.padding === opts.padding &&
    previous.targetSize === opts.targetSize &&
    previous.minColumns === opts.minColumns &&
    previous.maxItemsPerRow === opts.maxItemsPerRow &&
    previous.footerHeight === opts.footerHeight &&
    previous.itemCount > 0 &&
    items.length >= previous.itemCount &&
    items[0] === previous.firstItem &&
    items[previous.itemCount - 1] === previous.lastItem;

  if (canReuse) {
    if (items.length === previous.itemCount && previous.layout.tiles.length === previous.itemCount) {
      return previous;
    }

    if (
      mode === "waterfall" &&
      previous.columnHeights &&
      previous.columnCount &&
      previous.columnWidth !== undefined &&
      previous.layout.tiles.length === previous.itemCount
    ) {
      const tiles = previous.layout.tiles;
      const columnHeights = previous.columnHeights.slice();
      const { height, tallest } = layoutWaterfallRange(
        items,
        previous.itemCount,
        tiles,
        columnHeights,
        previous.columnCount,
        previous.columnWidth,
        opts.gap,
        opts.padding,
        opts.footerHeight,
        previous.layout.tallest,
      );
      return {
        ...previous,
        layout: { tiles, height, tallest },
        itemCount: items.length,
        lastItem: items[items.length - 1],
        columnHeights,
      };
    }

    if (
      mode === "adaptive" &&
      previous.lastRowStart !== undefined &&
      previous.lastRowY !== undefined &&
      previous.layout.tiles.length === previous.itemCount &&
      previous.lastRowStart <= previous.itemCount
    ) {
      const tiles = previous.layout.tiles;
      tiles.length = previous.lastRowStart;
      const { height, tallest, lastRowStart, lastRowY, prefixTallest } = layoutAdaptiveRange(
        items,
        previous.lastRowStart,
        previous.lastRowY,
        tiles,
        availableWidth,
        opts.gap,
        opts.padding,
        opts.targetSize,
        opts.maxItemsPerRow,
        opts.footerHeight,
        previous.prefixTallest ?? 0,
      );
      return {
        ...previous,
        layout: { tiles, height, tallest },
        itemCount: items.length,
        lastItem: items[items.length - 1],
        lastRowStart,
        lastRowY,
        prefixTallest,
      };
    }

    if (
      mode === "grid" &&
      previous.columnCount &&
      previous.tileSize !== undefined &&
      previous.tileHeight !== undefined &&
      previous.layout.tiles.length === previous.itemCount
    ) {
      const tiles = previous.layout.tiles;
      const { columnCount, tileSize, tileHeight } = previous;
      for (let index = previous.itemCount; index < items.length; index += 1) {
        const column = index % columnCount;
        const row = Math.floor(index / columnCount);
        tiles.push({
          index,
          x: opts.padding + column * (tileSize + opts.gap),
          y: opts.padding + row * (tileHeight + opts.gap),
          width: tileSize,
          height: tileHeight,
        });
      }
      const rowCount = Math.ceil(items.length / columnCount);
      const height = opts.padding + rowCount * tileHeight + (rowCount - 1) * opts.gap + opts.padding;
      return {
        ...previous,
        layout: { tiles, height, tallest: tileHeight },
        itemCount: items.length,
        lastItem: items[items.length - 1],
      };
    }

    if (mode === "list" && previous.layout.tiles.length === previous.itemCount) {
      const rowHeight = 80;
      const tiles = previous.layout.tiles;
      for (let index = previous.itemCount; index < items.length; index += 1) {
        tiles.push({
          index,
          x: opts.padding,
          y: opts.padding + index * (rowHeight + opts.gap),
          width: availableWidth,
          height: rowHeight,
        });
      }
      const height = opts.padding + items.length * (rowHeight + opts.gap) - opts.gap + opts.padding;
      return {
        ...previous,
        layout: { tiles, height, tallest: rowHeight },
        itemCount: items.length,
        lastItem: items[items.length - 1],
      };
    }
  }

  if (mode === "waterfall") {
    const fittingColumns = Math.max(1, Math.floor((availableWidth + opts.gap) / (opts.targetSize + opts.gap)));
    const columnCount = Math.max(opts.minColumns, fittingColumns);
    const columnWidth = (availableWidth - opts.gap * (columnCount - 1)) / columnCount;
    const columnHeights = Array.from({ length: columnCount }, () => opts.padding);
    const tiles: LayoutTile[] = [];
    const { height, tallest } = layoutWaterfallRange(
      items,
      0,
      tiles,
      columnHeights,
      columnCount,
      columnWidth,
      opts.gap,
      opts.padding,
      opts.footerHeight,
      0,
    );
    return {
      layout: { tiles, height, tallest },
      mode,
      containerWidth,
      ...opts,
      itemCount: items.length,
      firstItem: items[0],
      lastItem: items[items.length - 1],
      columnHeights,
      columnCount,
      columnWidth,
    };
  }

  if (mode === "adaptive") {
    const tiles: LayoutTile[] = [];
    const { height, tallest, lastRowStart, lastRowY, prefixTallest } = layoutAdaptiveRange(
      items,
      0,
      opts.padding,
      tiles,
      availableWidth,
      opts.gap,
      opts.padding,
      opts.targetSize,
      opts.maxItemsPerRow,
      opts.footerHeight,
      0,
    );
    return {
      layout: { tiles, height, tallest },
      mode,
      containerWidth,
      ...opts,
      itemCount: items.length,
      firstItem: items[0],
      lastItem: items[items.length - 1],
      lastRowStart,
      lastRowY,
      prefixTallest,
    };
  }

  if (mode === "grid") {
    const fittingColumns = Math.max(1, Math.floor((availableWidth + opts.gap) / (opts.targetSize + opts.gap)));
    const columnCount = Math.max(opts.minColumns, fittingColumns);
    const tileSize = (availableWidth - opts.gap * (columnCount - 1)) / columnCount;
    const tileHeight = tileSize + opts.footerHeight;
    const tiles: LayoutTile[] = new Array(items.length);
    for (let index = 0; index < items.length; index += 1) {
      const column = index % columnCount;
      const row = Math.floor(index / columnCount);
      tiles[index] = {
        index,
        x: opts.padding + column * (tileSize + opts.gap),
        y: opts.padding + row * (tileHeight + opts.gap),
        width: tileSize,
        height: tileHeight,
      };
    }
    const rowCount = Math.ceil(items.length / columnCount);
    const height = opts.padding + rowCount * tileHeight + (rowCount - 1) * opts.gap + opts.padding;
    return {
      layout: { tiles, height, tallest: tileHeight },
      mode,
      containerWidth,
      ...opts,
      itemCount: items.length,
      firstItem: items[0],
      lastItem: items[items.length - 1],
      columnCount,
      tileSize,
      tileHeight,
    };
  }

  const layout = buildListLayout(items, containerWidth, opts);
  return {
    layout,
    mode,
    containerWidth,
    ...opts,
    itemCount: items.length,
    firstItem: items[0],
    lastItem: items[items.length - 1],
  };
}

export function getVisibleTiles(layout: Layout, tallest: number, top: number, bottom: number): LayoutTile[] {
  // Tile tops are ordered in every layout, but waterfall bottoms are not.
  const { tiles } = layout;
  let lo = 0;
  let hi = tiles.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (tiles[mid].y + tallest < top) lo = mid + 1;
    else hi = mid;
  }
  const visible = [];
  for (let i = lo; i < tiles.length && tiles[i].y <= bottom; i++) {
    if (tiles[i].y + tiles[i].height >= top) visible.push(tiles[i]);
  }
  return visible;
}

export type NavigationKey = "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight";

function distanceToSpan(point: number, start: number, size: number) {
  return Math.max(0, start - point, point - start - size);
}

export function adjacentTile(layout: Layout, mode: LayoutMode, index: number, key: NavigationKey): LayoutTile | undefined {
  const current = layout.tiles[index];
  if (!current) return;
  const step = key === "ArrowUp" || key === "ArrowLeft" ? -1 : 1;
  if (mode === "list") return layout.tiles[index + step];
  const horizontal = key === "ArrowLeft" || key === "ArrowRight";
  if (horizontal && mode !== "waterfall") {
    const next = layout.tiles[index + step];
    return next?.y === current.y ? next : undefined;
  }

  let best: LayoutTile | undefined;
  if (horizontal) {
    // A tall waterfall image may share an edge with several shorter images.
    const center = current.y + current.height / 2;
    for (const tile of getVisibleTiles(layout, layout.tallest, current.y, current.y + current.height)) {
      if ((tile.x - current.x) * step <= 0) continue;
      if (!best || (tile.x - best.x) * step < 0 ||
          (tile.x === best.x && distanceToSpan(center, tile.y, tile.height) < distanceToSpan(center, best.y, best.height))) {
        best = tile;
      }
    }
    return best;
  }

  // Tops are sorted. Stay in the waterfall column, or project the center onto the next row.
  const center = current.x + current.width / 2;
  for (let i = index + step; i >= 0 && i < layout.tiles.length; i += step) {
    const tile = layout.tiles[i];
    if (mode === "waterfall") {
      if (tile.x === current.x) return tile;
      continue;
    }
    if (tile.y === current.y) continue;
    if (best && tile.y !== best.y) break;
    if (!best || distanceToSpan(center, tile.x, tile.width) < distanceToSpan(center, best.x, best.width)) best = tile;
  }
  return best;
}
