import { expect, it } from "vitest";
import { movePin, orderCreators, type CreatorOrder } from "../src/client/creator-order";

const people = ["a", "b", "c", "d", "e"].map((id, index) => ({
  id, count: index, favorite: id === "b" || id === "c", subscribed: id === "b" || id === "d",
}));
const order: CreatorOrder = { field: "count", descending: true, pins: ["e", "a"], favorites: true, subscriptions: true };

it("keeps pins separate and applies favorite, subscription and sort precedence", () => {
  const sorted = orderCreators(people, order);
  expect(sorted.pinCount).toBe(2);
  expect(sorted.entries.map(c => c.id)).toEqual(["e", "a", "b", "c", "d"]);
  expect(orderCreators(people, { ...order, subscriptions: false }).entries.map(c => c.id))
    .toEqual(["e", "a", "c", "b", "d"]);
});

it("moves visible pins around a target without losing hidden pins", () => {
  const pins = movePin(["a", "hidden", "e"], "e", "a", false);
  expect(pins).toEqual(["e", "a", "hidden"]);
  expect(movePin(pins, "e", "a", true)).toEqual(["a", "e", "hidden"]);
  expect(orderCreators(people.slice(1), { ...order, pins }).pinCount).toBe(1);
});

it("orders by live metrics with stable ties and keeps missing dates last", () => {
  const stats = new Map([
    ["a", { id: "a", recent: 90, unread: 2, starred: 1 }],
    ["b", { id: "b", recent: 40, unread: 2, starred: 3 }],
  ]);
  const base = { favorites: false, subscriptions: false, pins: [] };
  function ids(field: CreatorOrder["field"], descending = true) {
    return orderCreators(people, { ...base, field, descending }, stats).entries.map(c => c.id).join("");
  }
  expect(ids("recent", false)).toBe("bacde");
  expect(ids("starred")).toBe("bacde");
  expect(ids("unread")).toBe("abcde");
  expect(ids("name")).toBe("edcba");
});
