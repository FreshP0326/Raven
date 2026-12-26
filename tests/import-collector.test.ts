import { describe, expect, it } from "vitest";
import { collectFromDrop, collectFromFileList, dragHasExternalFiles } from "../src/client/import/collector";

function fileEntry(name: string, unreadable = false): FileSystemFileEntry {
  return {
    isFile: true, isDirectory: false, name,
    file: (done: (file: File) => void, failed: () => void) => unreadable ? failed() : done(new File(["image"], name)),
  } as unknown as FileSystemFileEntry;
}
function directory(name: string, batches: FileSystemEntry[][]): FileSystemDirectoryEntry {
  return {
    isFile: false, isDirectory: true, name,
    createReader: () => { let index = 0; return { readEntries: (done: (entries: FileSystemEntry[]) => void) => done(batches[index++] ?? []) }; },
  } as unknown as FileSystemDirectoryEntry;
}

describe("media import collection", () => {
  it("captures drop entries synchronously, drains directory batches and reports unreadable siblings", async () => {
    const folder = directory("参考", [
      [fileEntry("first.png")],
      [fileEntry("bad.png", true), directory("空目录", []), directory("深层", [[fileEntry("art.psd")]])],
    ]);
    const items = [
      { kind: "file", webkitGetAsEntry: () => folder },
      { kind: "file", webkitGetAsEntry: () => null, getAsFile: () => new File(["image"], "fallback.png") },
    ];
    const transfer = { items, types: ["Files"] } as unknown as DataTransfer;
    const captured = collectFromDrop(transfer);
    items.length = 0;
    const result = await captured.start();
    expect(result.entries.map((entry) => entry.relativePath)).toEqual(["参考/first.png", "参考/深层/art.psd", "fallback.png"]);
    expect(result.warnings).toEqual([{ path: "参考/bad.png", reason: "unreadable" }, { path: "参考/空目录", reason: "empty-dir" }]);
  });

  it("keeps folder picker paths and ignores internal image drags", () => {
    const file = new File(["psd"], "art.psd");
    Object.defineProperty(file, "webkitRelativePath", { value: "参考/角色/art.psd" });
    const result = collectFromFileList([file] as unknown as FileList);
    expect(result.entries[0].relativePath).toBe("参考/角色/art.psd");
    expect(dragHasExternalFiles({ types: ["text/uri-list", "text/html"] } as unknown as DataTransfer)).toBe(false);
    expect(dragHasExternalFiles({ types: ["Files"] } as unknown as DataTransfer)).toBe(true);
  });
});
