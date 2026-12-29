// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SyncSettingsPanel } from "../src/client/components/SyncSettingsPanel";
import { revealSetting } from "../src/client/components/reveal-setting";
import { searchSettings } from "../src/client/settings-search";
import { getVisibleSettingsSections } from "../src/client/settings-sections";

const sections = getVisibleSettingsSections(true);

it("searches visible controls by alias and disambiguates identical labels", () => {
  expect(searchSettings(sections, " 社交媒体 ")).toMatchObject([
    { label: "社交平台同步视频", tab: "规则与调度", section: { id: "sync" } },
  ]);
  expect(searchSettings(getVisibleSettingsSections(false), "社交媒体")).toEqual([]);
  expect(searchSettings(sections, "下载并发")).toMatchObject([
    { section: { id: "sync" }, tab: "下载", label: "同步下载并发" }, { section: { id: "network" }, label: "词典下载并发" },
  ]);
  expect(searchSettings(sections, "每次同步上限")).toMatchObject([
    { label: "每次同步上限", section: { id: "sync" }, tab: "规则与调度" },
  ]);
  expect(searchSettings(sections, " ui缩放 ")[0].label).toBe("UI 缩放比例");
});

it("waits for sync settings, switches tabs and expands details without saving", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    requests.push(String(init.body));
    return Response.json({
      subscription: { order: ["pixiv"], mode: "priority" }, avatar: { order: ["pixiv"] },
      enabled: false, downloads: 3, scans: 2, retries: 1, status: { running: false, queued: 0 },
    });
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  const current = () => host.querySelector(".settings-search-highlight")?.textContent;
  let clear = revealSetting(host, searchSettings(sections, "社交媒体")[0]);
  try {
    await act(async () => root.render(createElement(SyncSettingsPanel, {
      profileId: "test", conversion: false, onTools: vi.fn(),
    })));
    expect(current()).toContain("社交平台同步视频");
    for (const [query, expected] of [["下载并发", "同步下载并发"], ["本地代理端口", "Gelbooru WARP 代理"], ["检查环境", "检查同步环境"], ["来源策略", "来源策略"], ["默认周期", "后台自动同步"]]) {
      clear?.();
      await act(async () => {
        clear = revealSetting(host, searchSettings(sections, query).find(hit => hit.section.id === "sync")!);
      });
      expect(current()).toContain(expected);
      if (query === "来源策略") expect(host.querySelector("details")?.open).toBe(true);
    }
    expect(requests.join("")).not.toContain('"patch"');
  } finally {
    clear?.();
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("opens the first match with Enter and restores the category navigation on clear", async () => {
  const { SettingsModal } = await import("../src/client/components/SettingsModal");
  const { DEFAULT_CONTROL_PREFERENCES, DEFAULT_PREVIEW_PREFERENCES } = await import("../src/client/ui-preferences");
  const { createDefaultNotificationPreferences } = await import("../src/client/notifications");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const change = vi.fn();
  try {
    act(() => root.render(createElement(SettingsModal, {
      isAdmin: false, initialSection: "controls", thumbnailWidth: null, thumbnailBackground: "auto",
      thumbnailSamples: [], mediaAccess: null, theme: "light", colorMode: "light", themePreset: "default",
      uiScale: 100, showSidebarCounts: true, chromeHideMode: "auto", sidebarDoubleClickAction: "toggle",
      controls: DEFAULT_CONTROL_PREFERENCES, preview: DEFAULT_PREVIEW_PREFERENCES, shortcutBindings: [],
      notifications: createDefaultNotificationPreferences(), onThumbnailWidthChange: change,
      onThumbnailBackgroundChange: change, onColorModeChange: change, onThemePresetChange: change,
      onUiScaleChange: change, onShowSidebarCountsChange: change, onChromeHideModeChange: change,
      onSidebarDoubleClickActionChange: change, onControlsChange: change, onPreviewChange: change,
      onShortcutBindingsChange: change, onNotificationsChange: change, onClose: change, onSignedOut: change,
    })));
    const input = host.querySelector<HTMLInputElement>('[aria-label="搜索设置"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "棋盘格");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector("nav small")?.textContent).toBe("预览");
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(host.querySelector(".settings-search-highlight strong")?.textContent).toBe("透明网格背景");
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="清除搜索"]')!.click());
    expect(host.querySelector('nav [aria-current="page"]')?.textContent).toBe("预览");
    expect(document.activeElement).toBe(input);
    expect(change).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
