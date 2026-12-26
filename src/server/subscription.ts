export const sites = {
  gelbooru: "Gelbooru",
  pixiv: "Pixiv",
  gallery: "X / gallery-dl",
  danbooru: "Danbooru",
} as const;

export type Provider = keyof typeof sites;
export type Subscription = { mode: "priority" | "all"; order: Provider[]; review: boolean };
export const defaultSubscription: Subscription = {
  mode: "priority", order: ["gelbooru"], review: false,
};

export function isSubscription(value: unknown): value is Subscription {
  return !!value && typeof value === "object" && "mode" in value && (value.mode === "priority" || value.mode === "all")
    && "review" in value && typeof value.review === "boolean"
    && "order" in value && Array.isArray(value.order) && value.order.length > 0
    && value.order.every(key => typeof key === "string" && Object.hasOwn(sites, key))
    && new Set(value.order).size === value.order.length;
}
