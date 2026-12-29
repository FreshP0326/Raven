import { useMemo, useSyncExternalStore } from "react";
import type { VaultApplicationService } from "../server/vault/index";

export const sortLabels = { name: "名称", count: "作品数量", recent: "最近入库", unread: "未读数量", starred: "收藏作品数" };
export type SortField = keyof typeof sortLabels;
export type SortStats = Awaited<ReturnType<VaultApplicationService["creatorSortStats"]>>[number];
export type CreatorOrder = {
  field: SortField;
  descending: boolean;
  favorites: boolean;
  subscriptions: boolean;
  pins: string[];
};

const defaults: CreatorOrder = { field: "name", descending: false, favorites: false, subscriptions: false, pins: [] };

function parseOrder(raw: string | null): CreatorOrder {
  if (!raw) return defaults;
  try {
    const value: Partial<CreatorOrder> = JSON.parse(raw);
    return {
      field: value.field && Object.hasOwn(sortLabels, value.field) ? value.field : "name",
      descending: value.descending === true,
      favorites: value.favorites === true,
      subscriptions: value.subscriptions === true,
      pins: Array.isArray(value.pins) ? [...new Set(value.pins.filter(id => typeof id === "string"))] : [],
    };
  } catch { return defaults; }
}

const temporary = new Map<string, string>();
function subscribe(update: () => void) {
  window.addEventListener("storage", update);
  window.addEventListener("raven:creator-order", update);
  return () => {
    window.removeEventListener("storage", update);
    window.removeEventListener("raven:creator-order", update);
  };
}

// The sidebar and the independently mounted context menu share this preference.
export function useCreatorOrder(profileId: string) {
  const key = "raven.creatorOrder." + profileId;
  function read() {
    try { return temporary.get(key) ?? localStorage.getItem(key); }
    catch { return temporary.get(key) ?? null; }
  }
  const raw = useSyncExternalStore(subscribe, read, () => null);
  const order = useMemo(() => parseOrder(raw), [raw]);
  function change(patch: Partial<CreatorOrder>) {
    const next = JSON.stringify({ ...parseOrder(read()), ...patch });
    try {
      localStorage.setItem(key, next);
      temporary.delete(key);
    } catch { temporary.set(key, next); }
    window.dispatchEvent(new Event("raven:creator-order"));
  }
  return { order, change };
}

type Entry = { id: string; favorite: boolean; subscribed: boolean; count: number };

// Both directory endpoints already return name order. Stable ties retain that order.
export function orderCreators<T extends Entry>(people: T[], order: CreatorOrder, stats?: Map<string, SortStats>) {
  const { field, descending, favorites, subscriptions, pins } = order;
  const ranks = new Map(pins.map((id, index) => [id, index]));
  const pinned = people.filter(c => ranks.has(c.id)).sort((a, b) => ranks.get(a.id)! - ranks.get(b.id)!);
  const rest = people.filter(c => !ranks.has(c.id));
  const direction = descending ? -1 : 1;
  if (field === "name" && descending) rest.reverse();
  if (favorites || subscriptions || field !== "name") {
    rest.sort((a, b) => {
      if (favorites && a.favorite !== b.favorite) return a.favorite ? -1 : 1;
      if (subscriptions && a.subscribed !== b.subscribed) return a.subscribed ? -1 : 1;
      if (field === "name") return 0;
      if (field === "count") return direction * (a.count - b.count);
      const left = stats?.get(a.id)?.[field] ?? 0;
      const right = stats?.get(b.id)?.[field] ?? 0;
      if (field === "recent" && !left !== !right) return left ? -1 : 1;
      return direction * (left - right);
    });
  }
  return { entries: pinned.concat(rest), pinCount: pinned.length };
}

export function movePin(pins: string[], id: string, target: string, after: boolean) {
  if (id === target || !pins.includes(id) || !pins.includes(target)) return pins;
  const next = pins.filter(pin => pin !== id);
  next.splice(next.indexOf(target) + Number(after), 0, id);
  return next;
}
