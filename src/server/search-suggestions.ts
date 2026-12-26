import type { ViewerDatabase } from "./db.js";
import { parseSearchQuery, resolveSearchField, type SearchField } from "./search-query.js";

export interface SearchSuggestion {
  kind: "field" | "value" | "operator";
  label: string;
  insertText: string;
  count: number | null;
}

export interface SearchSuggestionResponse {
  replace: { start: number; end: number };
  suggestions: SearchSuggestion[];
}

interface SuggestionOptions {
  query: string;
  caret: number;
  folder?: string;
  includeSubfolders?: boolean;
  trash?: boolean;
}

const fields: Array<{ field: SearchField; label: string; insertText: string; aliases: string[] }> = [
  { field: "type", label: "类型", insertText: "类型:", aliases: ["type", "类型"] },
  { field: "ext", label: "扩展名", insertText: "格式:", aliases: ["ext", "格式", "扩展名"] },
  { field: "tag", label: "标签任一", insertText: "标签:", aliases: ["tag", "标签"] },
  { field: "tag-all", label: "全部标签", insertText: "全部标签:", aliases: ["tag-all", "全部标签"] },
  { field: "size", label: "文件大小", insertText: "大小:", aliases: ["size", "大小", "文件大小"] },
  { field: "width", label: "宽度", insertText: "宽度:", aliases: ["width", "宽度", "宽"] },
  { field: "height", label: "高度", insertText: "高度:", aliases: ["height", "高度", "高"] },
  { field: "created", label: "创建时间", insertText: "创建时间:", aliases: ["created", "创建时间"] },
  { field: "modified", label: "文件修改时间", insertText: "文件修改时间:", aliases: ["modified", "修改时间", "文件修改时间"] },
  { field: "updated", label: "Eagle 更新时间", insertText: "更新时间:", aliases: ["updated", "更新时间", "元数据更新时间"] },
  { field: "domain", label: "来源域名", insertText: "来源域名:", aliases: ["domain", "source", "来源域名"] },
  { field: "starred", label: "星标", insertText: "星标:", aliases: ["starred", "星标"] },
  { field: "has", label: "存在字段", insertText: "有:", aliases: ["has", "有"] },
  { field: "missing", label: "缺少字段", insertText: "无:", aliases: ["missing", "无"] },
];

function tokenRange(query: string, caret: number): { start: number; end: number } {
  const safeCaret = Math.min(query.length, Math.max(0, caret));
  let start = safeCaret;
  let end = safeCaret;
  let quoted = false;
  for (let index = 0; index < safeCaret; index += 1) {
    if (query[index] === '"') quoted = !quoted;
    if (!quoted && /\s/u.test(query[index])) start = index + 1;
  }
  quoted = false;
  for (let index = start; index < query.length; index += 1) {
    if (query[index] === '"') quoted = !quoted;
    if (!quoted && /\s/u.test(query[index])) {
      end = index;
      return { start, end };
    }
  }
  return { start, end: query.length };
}

function quoteSuggestion(value: string): string {
  return /[\s,，]/u.test(value) ? `"${value.replaceAll('"', "")}"` : value;
}

export function buildSearchSuggestions(db: ViewerDatabase, options: SuggestionOptions): SearchSuggestionResponse {
  const range = tokenRange(options.query, options.caret);
  const token = options.query.slice(range.start, range.end);
  const unsignedToken = token.startsWith("-") ? token.slice(1) : token;
  const colon = unsignedToken.search(/[:：]/u);
  if (colon < 0) {
    const prefix = unsignedToken.normalize("NFKC").toLocaleLowerCase();
    return {
      replace: range,
      suggestions: fields
        .filter((entry) => !prefix || entry.aliases.some((alias) => alias.toLocaleLowerCase().includes(prefix)) || entry.label.includes(unsignedToken))
        .slice(0, 12)
        .map((entry) => ({
          kind: "field",
          label: entry.label,
          insertText: `${token.startsWith("-") ? "-" : ""}${entry.insertText}`,
          count: null,
        })),
    };
  }

  const fieldText = unsignedToken.slice(0, colon);
  const field = resolveSearchField(fieldText);
  if (!field) return { replace: range, suggestions: [] };
  const rawValue = unsignedToken.slice(colon + 1);
  const lastComma = Math.max(rawValue.lastIndexOf(","), rawValue.lastIndexOf("，"));
  const valuePrefix = rawValue.slice(lastComma + 1).replace(/^"|"$/g, "");
  const valueStart = range.start + (token.startsWith("-") ? 1 : 0) + colon + 1 + lastComma + 1;
  const replace = { start: valueStart, end: range.end };
  if (["size", "width", "height"].includes(field)) {
    return {
      replace,
      suggestions: [">=", ">", "<=", "<", "="].filter((operator) => operator.startsWith(valuePrefix)).map((operator) => ({
        kind: "operator",
        label: operator,
        insertText: operator,
        count: null,
      })),
    };
  }
  if (["created", "modified", "updated"].includes(field)) {
    const today = new Date();
    const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    return {
      replace,
      suggestions: [
        { kind: "operator" as const, label: "从今天开始", insertText: `>=${date}`, count: null },
        { kind: "operator" as const, label: "日期范围", insertText: `${date}..${date}`, count: null },
      ],
    };
  }

  const baseQuery = `${options.query.slice(0, range.start)} ${options.query.slice(range.end)}`.trim();
  let baseSearch;
  try {
    baseSearch = parseSearchQuery(baseQuery);
  } catch {
    baseSearch = parseSearchQuery("");
  }
  const values = db.getSearchSuggestionValues(field, valuePrefix, {
    folder: options.folder,
    includeSubfolders: options.includeSubfolders,
    search: baseSearch,
    trash: options.trash,
    imagesOnly: options.trash ? false : (field === "type" || field === "ext" ? false : !baseSearch.requiresAllMedia),
  });
  const filteredValues = field === "type" && valuePrefix
    ? values.filter((value) => value.value.includes(valuePrefix.toLocaleLowerCase()) || value.label.includes(valuePrefix))
    : values;
  return {
    replace,
    suggestions: filteredValues.map((value) => ({
      kind: "value",
      label: value.label,
      insertText: quoteSuggestion(value.value),
      count: value.count,
    })),
  };
}
