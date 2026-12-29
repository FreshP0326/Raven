// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CreatorArtworkPicker } from "../src/client/components/CreatorArtworkPicker";
import {
  CREATOR_COVER_HEIGHT_RATIO,
  computeCoverMetrics,
  coverAvatarOverlayLayout,
} from "../src/client/components/creator-cover-metrics";
import { CreatorProfile } from "../src/client/components/CreatorProfile";
import type { CreatorDetail, CreatorDirectory } from "../src/server/vault/index";

function makeDetail(overrides: Partial<CreatorDetail> = {}): CreatorDetail {
  return {
    bytes: 1024,
    unread: 0,
    starred: 0,
    subscription: null,
    globalSubscription: null,
    banner: {
      id: "banner-1",
      name: "Cover Artwork",
      ext: "png",
      modificationTime: 1000,
    },
    avatar: {
      kind: "asset",
      id: "avatar-1",
      name: "Avatar Artwork",
      ext: "png",
      modificationTime: 1000,
    },
    lastSync: null,
    identities: [],
    note: "",
    bannerPosition: 47,
    customBanner: true,
    customAvatar: true,
    avatarPolicy: { order: ["pixiv", "twitter", "danbooru"] },
    avatarSelection: null,
    avatarAccounts: [],
    avatarItems: [],
    ...overrides,
  };
}

function makePerson(overrides: Partial<CreatorDirectory["creators"][number]> = {}): CreatorDirectory["creators"][number] {
  return {
    due: null,
    strategy: null,
    review: false,
    id: "creator-1",
    name: "Test Creator",
    topic: false,
    accounts: [],
    extras: {},
    rules: {},
    hours: null,
    syncError: null,
    provider: null,
    sourceTag: null,
    count: 10,
    favorite: false,
    subscribed: false,
    aliases: [],
    folderIds: [],
    updated: 0,
    groups: [],
    avatar: null,
    ...overrides,
  };
}

function dragCover(wrap: HTMLElement, deltaY: number) {
  wrap.setPointerCapture = vi.fn();
  for (const type of ["pointerdown", "pointermove", "pointerup"]) {
    wrap.dispatchEvent(new MouseEvent(type, { bubbles: true, clientY: type === "pointerdown" ? 0 : deltaY }));
  }
}

function flushPromises() {
  return new Promise<void>((resolvePromise) => {
    setTimeout(resolvePromise, 0);
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("creator cover metrics", () => {
  it("computes desktop, wide, narrow, empty-cover, and fallback metrics", () => {
    const mid = computeCoverMetrics(1160, 162.4, true);
    expect(mid.aspectRatio).toBeCloseTo(1160 / 162.4, 3);
    expect(mid.portraitSize).toBe(78);
    expect(mid.portraitInset).toBe(32);

    const wide = computeCoverMetrics(1680, 175, true);
    expect(wide.aspectRatio).toBeCloseTo(9.6, 5);
    expect(wide.height).toBe(175);

    const narrow = computeCoverMetrics(400, 96, true);
    expect(narrow.aspectRatio).toBeCloseTo(400 / 96, 3);
    expect(narrow.portraitSize).toBe(64);
    expect(narrow.portraitInset).toBe(14);

    // Must ignore the 58px empty-banner placeholder height when no cover image exists.
    const empty = computeCoverMetrics(1160, 58, false);
    expect(empty.height).toBeCloseTo(162.4, 3);
    expect(empty.aspectRatio).toBeCloseTo(1160 / 162.4, 3);

    const fallback = computeCoverMetrics(0, 0, false);
    expect(fallback.aspectRatio).toBeCloseTo(1 / CREATOR_COVER_HEIGHT_RATIO, 5);

    const layout = coverAvatarOverlayLayout(wide);
    expect(layout.left).toBe(`${((wide.portraitInset / wide.width) * 100).toFixed(3)}%`);
    expect(layout.top).toBe(`calc(100% - ${((wide.portraitOverlap / wide.height) * 100).toFixed(3)}%)`);
    expect(layout.width).toBe(`${((wide.portraitSize / wide.width) * 100).toFixed(3)}%`);
    expect(layout.marginBottom).toBe(`${(((wide.portraitSize - wide.portraitOverlap) / wide.width) * 100).toFixed(3)}%`);
  });
});

describe("CreatorArtworkPicker banner framing", () => {
  it("matches coverMetrics aspect ratio, proportional avatar overlay, and reports drag changes", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [], nextCursor: null, mediaAccess: null }), {
      headers: { "content-type": "application/json" },
    })));
    const metrics = computeCoverMetrics(1680, 175, true);
    const expectedOverlay = coverAvatarOverlayLayout(metrics);
    const onPreviewChange = vi.fn();
    const detail = makeDetail({ bannerPosition: 47 });
    const host = document.createElement("div");
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(createElement(CreatorArtworkPicker, {
          creatorId: "creator-1",
          slot: "banner",
          detail,
          access: null,
          busy: false,
          coverMetrics: metrics,
          onPreviewChange,
          onSave: vi.fn(),
        }));
        await flushPromises();
      });

      const sample = host.querySelector<HTMLImageElement>(".cover-sample");
      const wrap = host.querySelector<HTMLDivElement>(".cover-preview-wrap");
      const overlay = host.querySelector<HTMLImageElement>(".cover-avatar-overlay");

      expect(sample).not.toBeNull();
      expect(Number(sample!.style.aspectRatio)).toBeCloseTo(metrics.aspectRatio, 5);
      expect(overlay?.style.left).toBe(expectedOverlay.left);
      const reducedTop = `calc(${(100 - Number(((metrics.portraitOverlap / metrics.height) * 100).toFixed(3))).toFixed(3)}%)`;
      expect([expectedOverlay.top, reducedTop]).toContain(overlay?.style.top);
      expect(overlay?.style.width).toBe(expectedOverlay.width);
      expect(wrap?.style.marginBottom).toBe(expectedOverlay.marginBottom);
      expect(wrap).not.toBeNull();

      await act(async () => {
        dragCover(wrap!, 30);
      });

      expect(sample!.style.objectPosition).toBe("center 72%");
      expect(onPreviewChange).toHaveBeenCalledWith({ banner: detail.banner, position: 72 });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});

describe("CreatorProfile banner framing integration", () => {
  it("tracks live cover aspect ratio on resize, live-previews drag changes, and reverts on cancel", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const detail = makeDetail({ bannerPosition: 47 });
    const person = makePerson({ provider: null });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/api/admin/creators")) {
        return new Response(JSON.stringify(detail), { headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ items: [], nextCursor: null, mediaAccess: null }), {
        headers: { "content-type": "application/json" },
      });
    }));

    const originalShowModal = HTMLDialogElement.prototype.showModal;
    const originalClose = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.open = false;
    };

    let currentRect = { width: 1680, height: 175 };
    let resizeCallback: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("creator-cover")) {
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: currentRect.width,
          bottom: currentRect.height,
          width: currentRect.width,
          height: currentRect.height,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
        toJSON: () => ({}),
      } as DOMRect;
    });

    const host = document.createElement("div");
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(createElement(CreatorProfile, {
          profileId: "default",
          person,
          groups: [],
          refreshGroups: vi.fn(),
          loaded: 10,
          grouped: false,
          selectedIds: new Set<string>(),
          mediaAccess: null,
          filter: "all",
          onFilter: vi.fn(),
          onOpenTasks: vi.fn(),
          tasksOpen: false,
          onReview: vi.fn(),
          onChanged: vi.fn(),
          onSimilarity: vi.fn(),
        }));
        await flushPromises();
      });

      const cover = host.querySelector<HTMLDivElement>(".creator-cover");
      const editButton = host.querySelector<HTMLButtonElement>(".creator-cover-edit");
      expect(cover).not.toBeNull();
      expect(editButton).not.toBeNull();
      const thumbnail = cover!.querySelector('img[src*="/thumbnail"]');
      expect(cover!.querySelector('img[src*="/preview"]')).toBeNull();
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 550)); });
      const preview = cover!.querySelector<HTMLImageElement>('img[src*="/preview"]');
      expect(thumbnail).not.toBeNull();
      expect(preview!.style.visibility).toBe("hidden");
      await act(async () => { preview!.dispatchEvent(new Event("load")); });
      expect(cover!.contains(thumbnail)).toBe(false);
      expect(preview!.style.visibility).toBe("visible");
      expect(cover!.style.objectPosition).toBe("center 47%");

      await act(async () => {
        editButton!.click();
        await flushPromises();
      });

      const drawer = host.querySelector<HTMLDialogElement>("dialog.creator-drawer");
      const sample = host.querySelector<HTMLImageElement>(".cover-sample");
      expect(drawer?.classList.contains("is-banner-picker")).toBe(true);
      expect(Number(sample!.style.aspectRatio)).toBeCloseTo(1680 / 175, 4);

      currentRect = { width: 1160, height: 162.4 };
      await act(async () => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      expect(Number(sample!.style.aspectRatio)).toBeCloseTo(1160 / 162.4, 4);

      const wrap = host.querySelector<HTMLDivElement>(".cover-preview-wrap");
      await act(async () => {
        dragCover(wrap!, 40);
      });
      expect(cover!.style.objectPosition).toBe("center 80%");

      const closeButton = host.querySelector<HTMLButtonElement>('button[aria-label="关闭"]');
      expect(closeButton).not.toBeNull();
      await act(async () => {
        closeButton!.click();
      });
      expect(cover!.style.objectPosition).toBe("center 47%");
    } finally {
      rectSpy.mockRestore();
      HTMLDialogElement.prototype.showModal = originalShowModal;
      HTMLDialogElement.prototype.close = originalClose;
      await act(async () => {
        root.unmount();
      });
    }
  });
});

describe("creator-profile.css banner ratio guard", () => {
  it("does not hardcode narrow cover-sample aspect ratios", () => {
    const css = readFileSync(resolve(process.cwd(), "src/client/components/creator-profile.css"), "utf8");
    expect(css).not.toMatch(/\.cover-sample\s*\{[^}]*aspect-ratio:\s*2\.8/);
    expect(css).not.toMatch(/\.cover-sample\s*\{[^}]*aspect-ratio:\s*4\s*[;}]/);
  });
});
