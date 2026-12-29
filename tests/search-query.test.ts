import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { ViewerDatabase } from "../src/server/db.js";
import { parseSearchQuery, SearchSyntaxError } from "../src/server/search-query.js";

const created: string[] = [];

afterEach(async () => {
  for (const path of created.splice(0)) await rm(path, { force: true });
});

function database(): ViewerDatabase {
  const path = join(tmpdir(), `raven-search-${Date.now()}-${Math.random()}.sqlite`);
  created.push(path, `${path}-wal`, `${path}-shm`);
  return new ViewerDatabase(path);
}

describe("search query parser", () => {
  it("parses bilingual clauses, ranges, exclusions and quoted tags", () => {
    const expression = parseSearchQuery('机器人 标签:"角色 设计",黑白 格式:psd,clip 大小:10MB..500MB -格式:gif');
    expect(expression.textTerms).toEqual(["机器人"]);
    expect(expression.clauses.map((clause) => clause.field)).toEqual(["tag", "ext", "size"]);
    expect(expression.clauses[0]?.values).toEqual(["角色 设计", "黑白"]);
    expect(expression.clauses[1]?.values).toEqual(["psd", "clip"]);
    expect(expression.clauses[2]?.values).toEqual([10 * 1024 ** 2, 500 * 1024 ** 2]);
    expect(expression.exclusions[0]?.values).toEqual(["gif"]);
    expect(expression.requiresAllMedia).toBe(true);
  });

  it("keeps embedded double quotes in a tag", () => {
    expect(parseSearchQuery('标签:"A ""B"" C"').clauses[0]?.values).toEqual(['a "b" c']);
  });

  it("reports the location of invalid syntax", () => {
    expect(() => parseSearchQuery('标签:"未闭合')).toThrowError(SearchSyntaxError);
    expect.assertions(4);
    try {
      parseSearchQuery("未知字段:值");
    } catch (error) {
      expect(error).toBeInstanceOf(SearchSyntaxError);
      expect((error as SearchSyntaxError).start).toBe(0);
      expect((error as SearchSyntaxError).end).toBeGreaterThan(0);
    }
  });
});

describe("combined metadata search", () => {
  it("combines fields with AND and repeated values with OR", () => {
    const db = database();
    db.upsertItems([
      {
        id: "PSD0001", name: "角色设计", ext: "psd", size: 20 * 1024 ** 2, width: 2400, height: 1600,
        tags: ["人物", "黑白"], annotation: "最终稿", url: "https://sub.artstation.com/artwork/1", star: 5,
        hasThumbnail: true, btime: new Date(2025, 3, 2).getTime(), modificationTime: 30,
      },
      {
        id: "CLIP001", name: "角色草稿", ext: "clip", size: 30 * 1024 ** 2, width: 1800, height: 2200,
        tags: ["人物"], url: "https://pixiv.net/artworks/2", modificationTime: 20,
      },
      { id: "GIF0001", name: "角色动图", ext: "gif", tags: ["人物", "黑白"], modificationTime: 10 },
    ]);

    const combined = db.queryItems({
      limit: 20,
      sort: "newest",
      imagesOnly: false,
      query: "标签:人物 格式:psd,clip 宽度:>=1900 -格式:gif 星标:true 有:备注 来源域名:artstation.com",
    });
    expect(combined.items.map((item) => item.id)).toEqual(["PSD0001"]);
    expect(combined.items[0]).toMatchObject({ mediaType: "design", star: true, previewCapability: "psd-composite" });

    const allTags = db.queryItems({ limit: 20, sort: "newest", imagesOnly: false, query: "全部标签:人物,黑白" });
    expect(new Set(allTags.items.map((item) => item.id))).toEqual(new Set(["PSD0001", "GIF0001"]));

    const missing = db.queryItems({ limit: 20, sort: "newest", imagesOnly: false, query: "无:来源" });
    expect(missing.items.map((item) => item.id)).toEqual(["GIF0001"]);
    db.close();
  });

  it("returns scoped suggestion counts", () => {
    const db = database();
    db.replaceFolders([{ id: "VISIBLE", name: "可见", children: [] }, { id: "PRIVATE", name: "私有", children: [] }]);
    db.upsertItems([
      { id: "VISIBLE1", name: "可见 PSD", ext: "psd", folders: ["VISIBLE"], tags: ["人物"] },
      { id: "PRIVATE1", name: "私有 PSD", ext: "psd", folders: ["PRIVATE"], tags: ["人物"] },
      { id: "VISIBLE2", name: "可见视频", ext: "mp4", folders: ["VISIBLE"] },
    ]);
    const values = db.getSearchSuggestionValues("ext", "", {
      folder: "VISIBLE",
      includeSubfolders: true,
      imagesOnly: false,
    });
    expect(values).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: "psd", count: 1 }),
      expect.objectContaining({ value: "mp4", count: 1 }),
    ]));
    db.close();
  });
});
