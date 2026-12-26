// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { FolderTree } from "../src/client/components/FolderTree";
import type { Folder } from "../src/client/types";

function renderTree(props: {
  folders: Folder[];
  totalItemCount?: number;
  showCounts?: boolean;
}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => {
    root.render(
      createElement(FolderTree, {
        folders: props.folders,
        selected: null,
        totalItemCount: props.totalItemCount,
        showCounts: props.showCounts,
        onSelect: () => undefined,
        dragActive: false,
        forbiddenIds: new Set<string>(),
        onFolderDragStart: null,
        onFolderDragEnd: null,
        onMoveDrop: () => undefined,
        rootAllowDrop: false,
      }),
    );
  });
  return {
    host,
    cleanup() {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const sampleFolders: Folder[] = [
  {
    id: "parent",
    name: "插画合集",
    path: "插画合集",
    itemCount: 0,
    totalCount: 1234,
    children: [
      { id: "leaf", name: "线稿", path: "插画合集 / 线稿", itemCount: 1234, totalCount: 1234, children: [] },
    ],
  },
  { id: "empty", name: "空目录", path: "空目录", itemCount: 0, totalCount: 0, children: [] },
  { id: "unknown", name: "未统计目录", path: "未统计目录", children: [] },
];

it("renders 所有素材 with formatted total count including 0", () => {
  const view = renderTree({ folders: sampleFolders, totalItemCount: 2500 });
  try {
    const allButton = view.host.querySelector(".all-items");
    expect(allButton?.textContent).toContain("所有素材");
    expect(view.host.textContent).not.toContain("所有图片");
    expect(allButton?.querySelector(".folder-count")?.textContent).toBe((2500).toLocaleString());
  } finally {
    view.cleanup();
  }

  const zeroView = renderTree({ folders: [], totalItemCount: 0 });
  try {
    const allButton = zeroView.host.querySelector(".all-items");
    expect(allButton?.textContent).toContain("所有素材");
    expect(allButton?.querySelector(".folder-count")?.textContent).toBe("0");
  } finally {
    zeroView.cleanup();
  }
});

it("displays recursive totalCount, 0 for empty folders, and omits undefined counts", () => {
  const view = renderTree({ folders: sampleFolders, totalItemCount: 1234 });
  try {
    const rows = [...view.host.querySelectorAll(".folder-name")];
    const byName = new Map(
      rows.map((row) => [
        row.querySelector(".folder-label span")?.textContent ?? "",
        row.querySelector(".folder-count")?.textContent,
      ]),
    );
    expect(byName.get("插画合集")).toBe((1234).toLocaleString());
    expect(byName.get("线稿")).toBe((1234).toLocaleString());
    expect(byName.get("空目录")).toBe("0");
    expect(byName.get("未统计目录")).toBeUndefined();
  } finally {
    view.cleanup();
  }
});

it("shows totalCount and 0 in folder search results", () => {
  const view = renderTree({ folders: sampleFolders, totalItemCount: 1234 });
  try {
    const input = view.host.querySelector<HTMLInputElement>('input[aria-label="搜索文件夹"]')!;
    setInputValue(input, "插画合集");
    expect(view.host.querySelector(".folder-search-results button b")?.textContent).toBe((1234).toLocaleString());

    setInputValue(input, "空目录");
    expect(view.host.querySelector(".folder-search-results button b")?.textContent).toBe("0");

    setInputValue(input, "未统计目录");
    expect(view.host.querySelector(".folder-search-results button b")).toBeNull();
  } finally {
    view.cleanup();
  }
});

it("hides counts on 所有素材, folder nodes, and search results when showCounts is false", () => {
  const view = renderTree({ folders: sampleFolders, totalItemCount: 1234, showCounts: false });
  try {
    expect(view.host.querySelector(".all-items .folder-count")).toBeNull();
    expect(view.host.querySelectorAll(".folder-count")).toHaveLength(0);

    const input = view.host.querySelector<HTMLInputElement>('input[aria-label="搜索文件夹"]')!;
    setInputValue(input, "空目录");
    expect(view.host.querySelector(".folder-search-results button b")).toBeNull();
  } finally {
    view.cleanup();
  }
});

it("virtualizes large folder trees while keeping search functional", () => {
  const origOffsetW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
  const origOffsetH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get(this: HTMLElement) { return this.classList.contains("folder-tree-content") ? 248 : 0; },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) { return this.classList.contains("folder-tree-content") ? 640 : 0; },
  });
  const manyFolders: Folder[] = Array.from({ length: 500 }, (_, i) => ({
    id: `f-${i}`,
    name: `目录-${i}`,
    path: `目录-${i}`,
    itemCount: i,
    totalCount: i,
    children: [],
  }));
  const view = renderTree({ folders: manyFolders, totalItemCount: 5000 });
  try {
    const renderedRows = view.host.querySelectorAll(".folder-row");
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(100);

    const input = view.host.querySelector<HTMLInputElement>('input[aria-label="搜索文件夹"]')!;
    setInputValue(input, "目录-499");
    expect(view.host.querySelector(".folder-search-results button strong")?.textContent).toBe("目录-499");
  } finally {
    if (origOffsetW) Object.defineProperty(HTMLElement.prototype, "offsetWidth", origOffsetW);
    if (origOffsetH) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetH);
    view.cleanup();
  }
});
