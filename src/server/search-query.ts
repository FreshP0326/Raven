import { GALLERY_IMAGE_EXTENSIONS, normalizeExtension, normalizeSourceDomain, normalizeTag, type MediaType } from "./media-types.js";

export type SearchField =
  | "type"
  | "ext"
  | "tag"
  | "tag-all"
  | "size"
  | "width"
  | "height"
  | "created"
  | "modified"
  | "updated"
  | "domain"
  | "starred"
  | "has"
  | "missing";

export type SearchOperator = "eq" | "gt" | "gte" | "lt" | "lte" | "range";
export type SearchValue = string | number | boolean;

export interface SearchClause {
  field: SearchField;
  operator: SearchOperator;
  values: SearchValue[];
  start: number;
  end: number;
}

export interface SearchExpression {
  textTerms: string[];
  textExclusions: string[];
  clauses: SearchClause[];
  exclusions: SearchClause[];
  requiresAllMedia: boolean;
}

export class SearchSyntaxError extends Error {
  readonly code = "INVALID_SEARCH_SYNTAX";

  constructor(message: string, readonly start: number, readonly end = start + 1) {
    super(message);
  }
}

const fieldAliases = new Map<string, SearchField>([
  ["type", "type"], ["类型", "type"],
  ["ext", "ext"], ["格式", "ext"], ["扩展名", "ext"],
  ["tag", "tag"], ["标签", "tag"],
  ["tag-all", "tag-all"], ["全部标签", "tag-all"],
  ["size", "size"], ["大小", "size"], ["文件大小", "size"],
  ["width", "width"], ["宽度", "width"], ["宽", "width"],
  ["height", "height"], ["高度", "height"], ["高", "height"],
  ["created", "created"], ["创建时间", "created"],
  ["modified", "modified"], ["文件修改时间", "modified"], ["修改时间", "modified"],
  ["updated", "updated"], ["更新时间", "updated"], ["eagle更新时间", "updated"], ["元数据更新时间", "updated"],
  ["domain", "domain"], ["source", "domain"], ["来源域名", "domain"],
  ["starred", "starred"], ["星标", "starred"],
  ["has", "has"], ["有", "has"],
  ["missing", "missing"], ["无", "missing"],
]);

const typeAliases = new Map<string, MediaType | "all">([
  ["image", "image"], ["图片", "image"], ["图像", "image"],
  ["animation", "animation"], ["动图", "animation"], ["动画", "animation"],
  ["video", "video"], ["视频", "video"],
  ["audio", "audio"], ["音频", "audio"], ["音乐", "audio"], ["声音", "audio"],
  ["model3d", "model3d"], ["3d", "model3d"], ["模型", "model3d"], ["3d模型", "model3d"],
  ["document", "document"], ["文档", "document"], ["pdf", "document"],
  ["design", "design"], ["设计", "design"], ["设计文件", "design"],
  ["font", "font"], ["字体", "font"],
  ["archive", "archive"], ["压缩包", "archive"], ["归档", "archive"],
  ["other", "other"], ["其他", "other"],
  ["all", "all"], ["全部", "all"], ["所有", "all"],
]);

const presenceAliases = new Map<string, string>([
  ["tag", "tag"], ["tags", "tag"], ["标签", "tag"],
  ["note", "note"], ["annotation", "note"], ["备注", "note"],
  ["source", "source"], ["来源", "source"],
  ["folder", "folder"], ["文件夹", "folder"],
  ["dimensions", "dimensions"], ["dimension", "dimensions"], ["尺寸", "dimensions"],
  ["thumbnail", "thumbnail"], ["缩略图", "thumbnail"],
]);

function findTokenEnd(input: string, start: number): number {
  let quoted = false;
  for (let index = start; index < input.length; index += 1) {
    const char = input[index];
    if (char === '"') quoted = !quoted;
    if (!quoted && /\s/u.test(char)) return index;
  }
  if (quoted) throw new SearchSyntaxError("引号未闭合", start, input.length);
  return input.length;
}

function splitValues(raw: string, offset: number): string[] {
  const values: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (char === '"') {
      if (quoted && raw[index + 1] === '"') {
        current += '"';
        index += 1;
        continue;
      }
      quoted = !quoted;
      continue;
    }
    if (!quoted && (char === "," || char === "，")) {
      if (!current.trim()) throw new SearchSyntaxError("筛选值不能为空", offset + index, offset + index + 1);
      values.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (quoted) throw new SearchSyntaxError("引号未闭合", offset, offset + raw.length);
  if (!current.trim()) throw new SearchSyntaxError("筛选值不能为空", offset, offset + raw.length);
  values.push(current.trim());
  return values;
}

function parseOperator(raw: string): { operator: SearchOperator; value: string } {
  for (const [prefix, operator] of [[">=", "gte"], ["<=", "lte"], [">", "gt"], ["<", "lt"], ["=", "eq"]] as const) {
    if (raw.startsWith(prefix)) return { operator, value: raw.slice(prefix.length).trim() };
  }
  return { operator: "eq", value: raw.trim() };
}

function parseSize(value: string, position: number): number {
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(value);
  if (!match) throw new SearchSyntaxError("文件大小格式无效", position, position + value.length);
  const number = Number(match[1]);
  const multipliers = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 } as const;
  const unit = (match[2]?.toLocaleLowerCase("en-US") ?? "b") as keyof typeof multipliers;
  return Math.round(number * multipliers[unit]);
}

function parseInteger(value: string, position: number): number {
  if (!/^\d+$/.test(value)) throw new SearchSyntaxError("尺寸必须是正整数", position, position + value.length);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 1_000_000) {
    throw new SearchSyntaxError("尺寸超出允许范围", position, position + value.length);
  }
  return parsed;
}

function parseDateStart(value: string, position: number): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new SearchSyntaxError("日期必须使用 YYYY-MM-DD", position, position + value.length);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    throw new SearchSyntaxError("日期无效", position, position + value.length);
  }
  return date.getTime();
}

function nextLocalDay(value: number): number {
  const date = new Date(value);
  date.setDate(date.getDate() + 1);
  return date.getTime();
}

function parseBoolean(value: string, position: number): boolean {
  const normalized = value.toLocaleLowerCase();
  if (["true", "1", "yes", "是"].includes(normalized)) return true;
  if (["false", "0", "no", "否"].includes(normalized)) return false;
  throw new SearchSyntaxError("星标值必须是 true/false 或 是/否", position, position + value.length);
}

function parseScalar(field: SearchField, value: string, position: number): SearchValue {
  switch (field) {
    case "type": {
      const mapped = typeAliases.get(value.toLocaleLowerCase());
      if (!mapped) throw new SearchSyntaxError(`未知素材类型：${value}`, position, position + value.length);
      return mapped;
    }
    case "ext": {
      const ext = normalizeExtension(value);
      if (!/^[a-z\d][a-z\d+_-]{0,15}$/i.test(ext)) throw new SearchSyntaxError("扩展名无效", position, position + value.length);
      return ext;
    }
    case "tag":
    case "tag-all": {
      const tag = normalizeTag(value);
      if (!tag) throw new SearchSyntaxError("标签不能为空", position, position + value.length);
      return tag;
    }
    case "domain": {
      const domain = normalizeSourceDomain(value);
      if (!domain) throw new SearchSyntaxError("来源域名无效", position, position + value.length);
      return domain;
    }
    case "starred":
      return parseBoolean(value, position);
    case "has":
    case "missing": {
      const mapped = presenceAliases.get(value.toLocaleLowerCase());
      if (!mapped) throw new SearchSyntaxError(`不支持检查字段：${value}`, position, position + value.length);
      return mapped;
    }
    case "size":
      return parseSize(value, position);
    case "width":
    case "height":
      return parseInteger(value, position);
    case "created":
    case "modified":
    case "updated":
      return parseDateStart(value, position);
  }
}

function parseClause(field: SearchField, raw: string, start: number, end: number): SearchClause {
  const values = splitValues(raw, start);
  if (["size", "width", "height", "created", "modified", "updated"].includes(field)) {
    if (values.length !== 1) throw new SearchSyntaxError("数值和日期条件一次只能指定一个范围", start, end);
    const range = values[0].split("..");
    if (range.length === 2) {
      if (!range[0] || !range[1]) throw new SearchSyntaxError("范围必须同时包含起点和终点", start, end);
      const lower = parseScalar(field, range[0], start);
      let upper = parseScalar(field, range[1], start + values[0].indexOf("..") + 2);
      if (["created", "modified", "updated"].includes(field)) upper = nextLocalDay(upper as number) - 1;
      if ((lower as number) > (upper as number)) throw new SearchSyntaxError("范围起点不能大于终点", start, end);
      return { field, operator: "range", values: [lower, upper], start, end };
    }
    if (range.length > 2) throw new SearchSyntaxError("范围格式无效", start, end);
    const parsed = parseOperator(values[0]);
    if (!parsed.value) throw new SearchSyntaxError("筛选值不能为空", start, end);
    const scalar = parseScalar(field, parsed.value, start + values[0].indexOf(parsed.value));
    if (parsed.operator === "eq" && ["created", "modified", "updated"].includes(field)) {
      return { field, operator: "range", values: [scalar, nextLocalDay(scalar as number) - 1], start, end };
    }
    const adjusted = ["created", "modified", "updated"].includes(field) && (parsed.operator === "lte" || parsed.operator === "gt")
      ? nextLocalDay(scalar as number) - 1
      : scalar;
    return { field, operator: parsed.operator, values: [adjusted], start, end };
  }
  return { field, operator: "eq", values: values.map((value) => parseScalar(field, value, start)), start, end };
}

function isNonImagePositive(clause: SearchClause): boolean {
  if (clause.field === "type") return clause.values.some((value) => value === "all" || !["image", "animation"].includes(String(value)));
  if (clause.field === "ext") return clause.values.some((value) => !GALLERY_IMAGE_EXTENSIONS.has(String(value)));
  return false;
}

export function resolveSearchField(value: string): SearchField | null {
  return fieldAliases.get(value.normalize("NFKC").toLocaleLowerCase()) ?? null;
}

export function parseSearchQuery(input: string): SearchExpression {
  const expression: SearchExpression = {
    textTerms: [],
    textExclusions: [],
    clauses: [],
    exclusions: [],
    requiresAllMedia: false,
  };
  let index = 0;
  while (index < input.length) {
    while (index < input.length && /\s/u.test(input[index])) index += 1;
    if (index >= input.length) break;
    const tokenStart = index;
    const negated = input[index] === "-";
    if (negated) index += 1;
    if (index >= input.length || /\s/u.test(input[index])) throw new SearchSyntaxError("排除符号后缺少条件", tokenStart, index);
    const tokenEnd = findTokenEnd(input, index);
    const token = input.slice(index, tokenEnd);
    const colonIndex = token.search(/[:：]/u);
    if (colonIndex >= 0) {
      const rawField = token.slice(0, colonIndex);
      const field = resolveSearchField(rawField);
      if (!field) throw new SearchSyntaxError(`未知搜索字段：${rawField}`, index, index + rawField.length);
      const rawValue = token.slice(colonIndex + 1);
      if (!rawValue) throw new SearchSyntaxError("筛选值不能为空", index + colonIndex + 1, tokenEnd);
      const clause = parseClause(field, rawValue, index + colonIndex + 1, tokenEnd);
      if (negated) expression.exclusions.push(clause);
      else {
        expression.clauses.push(clause);
        if (isNonImagePositive(clause)) expression.requiresAllMedia = true;
      }
    } else {
      let value = token;
      if (value.startsWith('"')) {
        if (!value.endsWith('"') || value.length < 2) throw new SearchSyntaxError("引号未闭合", index, tokenEnd);
        value = value.slice(1, -1);
      }
      const normalized = value.trim();
      if (normalized) (negated ? expression.textExclusions : expression.textTerms).push(normalized);
    }
    index = tokenEnd;
  }
  return expression;
}

export function searchUsesMetadataBackfill(expression: SearchExpression): boolean {
  return [...expression.clauses, ...expression.exclusions].some((clause) =>
    clause.field === "starred" || (clause.field === "has" || clause.field === "missing") && clause.values.includes("thumbnail"),
  );
}
