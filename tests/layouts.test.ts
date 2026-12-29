import { expect, it } from "vitest";
import { adjacentTile, buildAdaptiveLayout, buildGridLayout, buildIncrementalLayout, buildListLayout, buildWaterfallLayout, getVisibleTiles, type IncrementalLayoutState, type LayoutMode } from "../src/client/layouts";

it("moves within grid rows and lands on the nearest available tile in a short last row", () => {
  const items = Array.from({ length: 8 }, () => ({ aspectRatio: 1 }));
  const grid = buildGridLayout(items, 650);
  expect(adjacentTile(grid, "grid", 1, "ArrowRight")?.index).toBe(2);
  expect(adjacentTile(grid, "grid", 2, "ArrowRight")).toBeUndefined();
  expect(adjacentTile(grid, "grid", 5, "ArrowDown")?.index).toBe(7);
  expect(adjacentTile(grid, "grid", 7, "ArrowUp")?.index).toBe(4);
  expect(adjacentTile(grid, "grid", 7, "ArrowDown")).toBeUndefined();
  const list = buildListLayout(items, 650);
  expect(adjacentTile(list, "list", 3, "ArrowLeft")?.index).toBe(2);
  expect(adjacentTile(list, "list", 0, "ArrowUp")).toBeUndefined();
});

it("navigates uneven rows and waterfall columns by geometry", () => {
  const options = { targetSize: 100, padding: 0, gap: 5 };
  const adaptive = buildAdaptiveLayout([1.5, 1.5, 1, 1, 1].map(aspectRatio => ({ aspectRatio })), 310, options);
  expect(adjacentTile(adaptive, "adaptive", 1, "ArrowDown")?.index).toBe(4);
  const waterfall = buildWaterfallLayout([0.33, 1, 1, 1, 1].map(aspectRatio => ({ aspectRatio })), 205, options);
  expect(adjacentTile(waterfall, "waterfall", 0, "ArrowRight")?.index).toBe(2);
  expect(adjacentTile(waterfall, "waterfall", 3, "ArrowLeft")?.index).toBe(0);
  expect(adjacentTile(waterfall, "waterfall", 0, "ArrowDown")?.index).toBe(4);
  expect(adjacentTile(waterfall, "waterfall", 4, "ArrowUp")?.index).toBe(0);
});

it("keeps intersecting tiles in display order, including tall images above the viewport", () => {
  const items = Array.from({ length: 120 }, (_, i) => ({ aspectRatio: [0.2, 5, 1, 2][i % 4] }));
  for (const build of [buildWaterfallLayout, buildAdaptiveLayout, buildGridLayout, buildListLayout]) {
    const layout = build(items, 1024);
    const tallest = Math.max(...layout.tiles.map(tile => tile.height));
    expect(layout.tallest).toBeCloseTo(tallest, 6);
    for (const top of [0, 750, layout.height - 400, layout.height]) {
      const expected = layout.tiles.filter(tile => tile.y + tile.height >= top && tile.y <= top + 400);
      expect(getVisibleTiles(layout, tallest, top, top + 400)).toEqual(expected);
    }
  }
});

it("reserves footerHeight cleanly in waterfall, adaptive, and grid layouts without overlapping tiles", () => {
  const items = Array.from({ length: 24 }, (_, i) => ({ aspectRatio: [0.6, 1.5, 1, 2][i % 4] }));
  const footerHeight = 44;
  for (const build of [buildWaterfallLayout, buildAdaptiveLayout, buildGridLayout]) {
    const base = build(items, 900, { gap: 10, padding: 10, targetSize: 200 });
    const withFooter = build(items, 900, { gap: 10, padding: 10, targetSize: 200, footerHeight });
    expect(withFooter.tiles.length).toBe(base.tiles.length);
    for (let i = 0; i < base.tiles.length; i += 1) {
      expect(withFooter.tiles[i].width).toBeCloseTo(base.tiles[i].width, 4);
      expect(withFooter.tiles[i].height).toBeCloseTo(base.tiles[i].height + footerHeight, 4);
    }
    const tallest = Math.max(...withFooter.tiles.map(tile => tile.height));
    expect(withFooter.tallest).toBeCloseTo(tallest, 6);
    const expected = withFooter.tiles.filter(tile => tile.y + tile.height >= 200 && tile.y <= 700);
    expect(getVisibleTiles(withFooter, tallest, 200, 700)).toEqual(expected);
  }
  const list = buildListLayout(items, 900, { footerHeight });
  expect(list.tiles.every(tile => tile.height === 80)).toBe(true);
});

it("matches full rebuilds bit-for-bit across incremental appends and invalidates on option/reset changes", () => {
  const allItems = Array.from({ length: 240 }, (_, i) => ({ aspectRatio: [0.4, 0.75, 1, 1.33, 1.8, 3.2][i % 6] }));
  const options = { gap: 8, padding: 10, targetSize: 190, minColumns: 1, maxItemsPerRow: 6, footerHeight: 26 };
  const builders = {
    waterfall: buildWaterfallLayout,
    adaptive: buildAdaptiveLayout,
    grid: buildGridLayout,
    list: buildListLayout,
  } as const;

  for (const mode of ["waterfall", "adaptive", "grid", "list"] as LayoutMode[]) {
    let state: IncrementalLayoutState | null = null;
    for (const count of [20, 80, 140, 200, 240]) {
      const slice = allItems.slice(0, count);
      state = buildIncrementalLayout(mode, slice, 1024, options, state);
      const full = builders[mode](slice, 1024, options);
      expect(state.layout).toEqual(full);
    }

    // Identical length & boundary items reuse previous state object reference.
    const same = buildIncrementalLayout(mode, allItems.slice(0, 240), 1024, options, state);
    expect(same).toBe(state);

    // Changing width invalidates and matches fresh build.
    const resized = buildIncrementalLayout(mode, allItems, 720, options, state);
    expect(resized.layout).toEqual(builders[mode](allItems, 720, options));

    // Replacing list items invalidates even with same length.
    const replaced = allItems.map((item) => ({ aspectRatio: 1 / item.aspectRatio }));
    const reset = buildIncrementalLayout(mode, replaced, 720, options, resized);
    expect(reset.layout).toEqual(builders[mode](replaced, 720, options));

    // Shrinking invalidates cleanly.
    const shrunk = buildIncrementalLayout(mode, replaced.slice(0, 30), 720, options, reset);
    expect(shrunk.layout).toEqual(builders[mode](replaced.slice(0, 30), 720, options));
  }
});
