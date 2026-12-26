import { mkdir, mkdtemp, readdir, readFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isBlockedOpenExtension,
  openOriginalWith,
  sanitizeOpenFilename,
} from "../scripts/raven-open-original.mjs";

const tempRoots: string[] = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "open-original-test-"));
  tempRoots.push(dir);
  return dir;
}

function makeStream(bytes: Uint8Array) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("sanitizeOpenFilename", () => {
  it("preserves normal filenames and normalizes ext to lowercase", () => {
    expect(sanitizeOpenFilename("photo.png")).toEqual({ filename: "photo.png", ext: ".png" });
    expect(sanitizeOpenFilename("ART.PSD")).toEqual({ filename: "ART.PSD", ext: ".psd" });
  });

  it("replaces Windows-illegal characters in Vault titles", () => {
    const result = sanitizeOpenFilename('a:b/c\\d*e?f"g<h>i|j.png');
    expect(result).toEqual({ filename: "a_b_c_d_e_f_g_h_i_j.png", ext: ".png" });
  });

  it("handles leading-dot extension-only names", () => {
    expect(sanitizeOpenFilename(".png")).toEqual({ filename: "file.png", ext: ".png" });
  });

  it("prefixes reserved Windows device names", () => {
    expect(sanitizeOpenFilename("CON.png")).toEqual({ filename: "_CON.png", ext: ".png" });
    expect(sanitizeOpenFilename("lpt1.txt")).toEqual({ filename: "_lpt1.txt", ext: ".txt" });
    expect(sanitizeOpenFilename("nul")).toEqual({ filename: "_nul", ext: "" });
  });

  it("truncates long Unicode and emoji names without splitting surrogate pairs", () => {
    const emojiName = "🎨".repeat(140) + ".png";
    const result = sanitizeOpenFilename(emojiName);
    expect(result).not.toBeNull();
    expect(result?.ext).toBe(".png");
    const stem = result!.filename.slice(0, -4);
    expect(Array.from(stem)).toHaveLength(120);
    expect(stem).toBe("🎨".repeat(120));
  });

  it("strips path traversal separators", () => {
    const result = sanitizeOpenFilename("../../secret.png");
    expect(result).not.toBeNull();
    expect(result?.filename).not.toContain("/");
    expect(result?.filename).not.toContain("\\");
    expect(result?.ext).toBe(".png");
  });

  it("returns null for empty names", () => {
    expect(sanitizeOpenFilename("")).toBeNull();
    expect(sanitizeOpenFilename("   ")).toBeNull();
  });
});

describe("isBlockedOpenExtension", () => {
  it.each([".exe", ".bat", ".cmd", ".ps1", ".vbs", ".js", ".lnk", ".url", ".msi", ".sh", ".dmg", ".EXE"])(
    "blocks %s",
    (ext) => {
      expect(isBlockedOpenExtension(ext)).toBe(true);
    },
  );

  it.each([".png", ".jpg", ".psd", ".clip", ".mp4", ".pdf", ".txt", ".zip", ".blend", ".ttf"])(
    "allows %s",
    (ext) => {
      expect(isBlockedOpenExtension(ext)).toBe(false);
    },
  );
});

describe("openOriginalWith", () => {
  it("downloads the original, stages it, calls openPath, and keeps the staged file", async () => {
    const userDataDir = await makeTempDir();
    const payload = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const fetchMock = vi.fn(async () => ({
      status: 200,
      headers: new Headers({
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent("示例:作品.png")}`,
      }),
      body: makeStream(payload),
    }));
    let openedPath = "";
    const openPath = vi.fn(async (filePath: string) => {
      openedPath = filePath;
      return "";
    });

    const result = await openOriginalWith(
      { fetch: fetchMock, userDataDir, openPath },
      { origin: "http://127.0.0.1:4177", id: "item_123", deleted: true },
    );

    expect(result).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:4177/media/item_123/download?deleted=1",
      { credentials: "include", redirect: "error", cache: "no-store" },
    );
    expect(openPath).toHaveBeenCalledTimes(1);
    expect(dirname(dirname(openedPath))).toBe(join(userDataDir, "open-external"));
    expect(basename(openedPath)).toBe("示例_作品.png");
    expect(new Uint8Array(await readFile(openedPath))).toEqual(payload);
  });

  it("omits ?deleted=1 when deleted is false", async () => {
    const userDataDir = await makeTempDir();
    const fetchMock = vi.fn(async () => ({
      status: 200,
      headers: new Headers({
        "content-disposition": "attachment; filename*=UTF-8''art.png",
      }),
      body: makeStream(new Uint8Array([1, 2, 3])),
    }));

    const result = await openOriginalWith(
      { fetch: fetchMock, userDataDir, openPath: async () => "" },
      { origin: "http://127.0.0.1:4177", id: "ITEM100" },
    );

    expect(result).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:4177/media/ITEM100/download",
      { credentials: "include", redirect: "error", cache: "no-store" },
    );
  });

  it("rejects invalid ids before calling fetch", async () => {
    const userDataDir = await makeTempDir();
    const fetchMock = vi.fn();
    const openPath = vi.fn(async () => "");

    const result = await openOriginalWith(
      { fetch: fetchMock, userDataDir, openPath },
      { origin: "http://127.0.0.1:4177", id: "../evil" },
    );

    expect(result).toEqual({ error: "非法素材 ID" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openPath).not.toHaveBeenCalled();
  });

  it.each([
    [401, "登录状态已失效，请重新登录"],
    [403, "此分享不允许打开原文件"],
    [404, "原文件不存在或已移出素材库"],
  ] as const)("maps HTTP %i responses to clear error messages", async (status, expected) => {
    const userDataDir = await makeTempDir();
    const cancel = vi.fn(async () => undefined);
    const body = Object.assign(makeStream(new Uint8Array()), { cancel });
    const result = await openOriginalWith(
      {
        fetch: async () => ({ status, headers: new Headers(), body }),
        userDataDir,
        openPath: async () => "",
      },
      { origin: "http://127.0.0.1:4177", id: "ITEM100" },
    );

    expect(result).toEqual({ error: expected });
    expect(cancel).toHaveBeenCalled();
  });

  it("prefers server JSON error messages on non-200 responses", async () => {
    const userDataDir = await makeTempDir();
    const result = await openOriginalWith(
      {
        fetch: async () => ({
          status: 403,
          headers: new Headers({ "content-type": "application/json; charset=utf-8" }),
          body: makeStream(new Uint8Array()),
          json: async () => ({ error: "无权下载此原图" }),
        }),
        userDataDir,
        openPath: async () => "",
      },
      { origin: "http://127.0.0.1:4177", id: "ITEM100" },
    );

    expect(result).toEqual({ error: "无权下载此原图" });
  });

  it.each(["tool.exe", "script.js", "bookmark.url"])(
    "blocks dangerous extension %s before writing to disk or calling openPath",
    async (filename) => {
      const userDataDir = await makeTempDir();
      const cancel = vi.fn(async () => undefined);
      const body = Object.assign(makeStream(new Uint8Array([1, 2, 3])), { cancel });
      const openPath = vi.fn(async () => "");

      const result = await openOriginalWith(
        {
          fetch: async () => ({
            status: 200,
            headers: new Headers({
              "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
            }),
            body,
          }),
          userDataDir,
          openPath,
        },
        { origin: "http://127.0.0.1:4177", id: "ITEM100" },
      );

      expect(result).toEqual({ error: "出于安全原因，不支持通过默认软件直接运行此类型文件" });
      expect(cancel).toHaveBeenCalled();
      expect(openPath).not.toHaveBeenCalled();
      await expect(readdir(join(userDataDir, "open-external"))).rejects.toThrow();
    },
  );

  it("cleans up the staged directory when openPath returns an error string", async () => {
    const userDataDir = await makeTempDir();
    const result = await openOriginalWith(
      {
        fetch: async () => ({
          status: 200,
          headers: new Headers({
            "content-disposition": "attachment; filename*=UTF-8''sample.psd",
          }),
          body: makeStream(new Uint8Array([1, 2, 3])),
        }),
        userDataDir,
        openPath: async () => "No application registered",
      },
      { origin: "http://127.0.0.1:4177", id: "ITEM100" },
    );

    expect(result).toEqual({ error: "无法使用默认软件打开此文件：No application registered" });
    expect(await readdir(join(userDataDir, "open-external"))).toEqual([]);
  });

  it("expires open-* directories older than 24 hours while retaining recent and unrelated directories", async () => {
    const userDataDir = await makeTempDir();
    const root = join(userDataDir, "open-external");
    const expiredDir = join(root, "open-old123");
    const recentDir = join(root, "open-new456");
    const unrelatedDir = join(root, "keep-me");
    await mkdir(expiredDir, { recursive: true });
    await mkdir(recentDir, { recursive: true });
    await mkdir(unrelatedDir, { recursive: true });

    const nowMs = Date.UTC(2026, 11, 23, 12, 0, 0);
    const oldTime = new Date(nowMs - 25 * 60 * 60 * 1000);
    const recentTime = new Date(nowMs - 2 * 60 * 60 * 1000);
    await utimes(expiredDir, oldTime, oldTime);
    await utimes(recentDir, recentTime, recentTime);
    await utimes(unrelatedDir, oldTime, oldTime);

    const result = await openOriginalWith(
      {
        fetch: async () => ({
          status: 200,
          headers: new Headers({
            "content-disposition": "attachment; filename*=UTF-8''fresh.png",
          }),
          body: makeStream(new Uint8Array([9, 8, 7])),
        }),
        userDataDir,
        openPath: async () => "",
        now: () => nowMs,
      },
      { origin: "http://127.0.0.1:4177", id: "ITEM200" },
    );

    expect(result).toEqual({ ok: true });
    const entries = await readdir(root);
    expect(entries).not.toContain("open-old123");
    expect(entries).toContain("open-new456");
    expect(entries).toContain("keep-me");
    expect(entries.filter((name) => name.startsWith("open-"))).toHaveLength(2);
  });
});
