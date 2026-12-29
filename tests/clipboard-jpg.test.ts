import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { copyOriginals } from "../scripts/raven-clipboard.mjs";

type Item = { data: { "text/uri-list": string } };
const desktop = vi.hoisted(() => ({ getPath: vi.fn(), write: vi.fn<(items: Item[]) => void>() }));
vi.mock("electron", () => ({
  app: { getPath: desktop.getPath },
  clipboard: { write: desktop.write },
  ClipboardItem: class {
    constructor(readonly data: Item["data"]) {}
  },
}));

it("copies white-backed JPGs, preserves other files and bypasses conversion for originals", async () => {
  const root = await mkdtemp(join(tmpdir(), "raven-jpg-"));
  desktop.getPath.mockReturnValue(root);
  const png = await sharp({ create: { width: 3, height: 2, channels: 4, background: "#0000" } }).png().toBuffer();
  const jpeg = await sharp(png).jpeg().toBuffer();
  const assets: Record<string, [string, string, BodyInit]> = {
    art: ["art.png", "image/png", png],
    photo: ["photo.jpeg", "image/jpeg", jpeg],
    text: ["note.txt", "text/plain", "hello"],
    broken: ["broken.png", "image/png", "bad"],
  };
  const session = { async fetch(url: string) {
    const [name, mime, data] = assets[new URL(url).pathname.split("/")[2]!]!;
    return new Response(data, { headers: {
      "Content-Type": mime, "Content-Disposition": "attachment; filename*=UTF-8''" + name,
    } });
  } };
  const files = () => desktop.write.mock.lastCall![0][0]!.data["text/uri-list"].split("\r\n").map(url => fileURLToPath(url));
  const copy = (ids: string[], jpg?: boolean) => copyOriginals(session, "https://example.test", ids, ids.length === 1, jpg);
  try {
    expect(await copy(["art"], true)).toMatchObject({ pixels: true, jpgCount: 1 });
    const [file] = files();
    expect(file).toMatch(/art\.jpg$/);
    expect(await sharp(file).metadata()).toMatchObject({ format: "jpeg", width: 3, height: 2 });
    expect(await sharp(file).raw().toBuffer()).toEqual(Buffer.alloc(18, 255));
    expect(await copy(["art", "photo", "text"], true)).toMatchObject({ count: 3, jpgCount: 2 });
    expect(await readFile(files()[1])).toEqual(jpeg);
    expect(await readFile(files()[2], "utf8")).toBe("hello");
    await copy(["art"]);
    expect(await readFile(files()[0])).toEqual(png);
    expect(await copy(["art", "broken"], true)).toHaveProperty("error");
    expect(desktop.write).toHaveBeenCalledTimes(3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
