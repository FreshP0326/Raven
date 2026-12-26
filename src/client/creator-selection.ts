export const scopes = { all: "全部作品", feed:"最新动态", unread:"未读", favorites: "我的收藏", subscriptions: "我的订阅", unassigned: "未归属" };
export type CreatorWorkFilter = "all" | "unread" | "starred";
export type CreatorSelection = { kind: keyof typeof scopes } | { kind: "group"; id: string } | { kind: "people"; ids: string[]; filter?: CreatorWorkFilter };

export function creatorParams(selection: CreatorSelection | null) {
  if (!selection || selection.kind === "all") return "";
  if (selection.kind === "people") {
    const params = "creators=" + selection.ids.join(",");
    if (selection.ids.length !== 1) return params;
    if (selection.filter === "unread") return params + "&creatorScope=unread";
    if (selection.filter === "starred") return params + "&minStar=1";
    return params;
  }
  if (selection.kind === "group") return "creatorGroup=" + selection.id;
  return "creatorScope=" + selection.kind;
}
