import { describe, expect, it } from "vitest";
import { fit, geometry, keepSlot, moveCamera, swapCompareItems, zoomCamera } from "../src/client/compare";

describe("comparison", () => {
  it("replaces only the discarded slot, including after a swap", () => {
    const queue = ["a", "b", "c", "d"];
    expect(keepSlot(queue, 0)).toEqual(["a", "c", "d"]);
    expect(keepSlot(swapCompareItems(queue, 0, 1), 1)).toEqual(["c", "a", "d"]);
    expect(keepSlot(["a", "b"], 1)).toEqual(["b"]);
    expect(queue).toEqual(["a", "b", "c", "d"]);
  });

  it("keeps the pixel under the pointer fixed through zoom and maps it across resolutions", () => {
    const pane = { width: 500, height: 300 };
    const image = { width: 6000, height: 3600 };
    const start = geometry(image, pane, fit);
    const camera = zoomCamera(start, 1 / start.ratio, 100, -50);
    const actual = geometry(image, pane, camera);
    expect(actual.width * actual.scale).toBe(image.width);
    expect((100 - actual.x) / actual.scale).toBeCloseTo(100);
    expect((-50 - actual.y) / actual.scale).toBeCloseTo(-50);
    const other = geometry({ width: 1500, height: 900 }, pane, camera);
    expect(other.x).toBeCloseTo(actual.x);
    expect(other.y).toBeCloseTo(actual.y);
  });

  it("clamps pan at the edges and resets offsets at fit", () => {
    const pane = { width: 500, height: 300 };
    const g = geometry(pane, pane, { ...fit, scale: 2 });
    const moved = geometry(pane, pane, moveCamera(g, 900, -600));
    expect([moved.x, moved.y]).toEqual([250, -150]);
    expect(zoomCamera(moved, 1)).toEqual(fit);
  });
});
