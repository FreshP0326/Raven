import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Check, ChevronDown, Copy, Minus, Square, X } from "lucide-react";
import { activateLibraryAndWait, api } from "../api";
import type { LibraryAdminResponse } from "../types";

export type ToolId = "gallery" | "ffmpeg" | "7zip";
export interface ToolStatus { id: ToolId; available: boolean; version?: string | null; path: string }
interface DesktopBridge {
  platform: string;
  arch: string;
  maintenance?: (action: "verify" | "reset" | "inspect" | "choose", value?: string, token?: string) =>
    Promise<{ error?: string; ok?: boolean; token?: string; tools?: ToolStatus[]; cancelled?: boolean }>;
  copyOriginals?: (ids: string[], image: boolean, asJpg?: boolean) => Promise<{ count: number; pixels: boolean; jpgCount?: number } | { error: string }>;
  openOriginal?: (id: string, deleted?: boolean) => Promise<{ ok: true } | { error: string }>;
  chooseLibrary?: () => Promise<string | null>;
  loginSite?: (site: "pixiv" | "x" | "instagram" | "pinterest" | "behance") => Promise<{ saved: boolean; error?: string; unverified?: boolean }>;
  minimize: () => void;
  toggleMaximize: () => void;
  close: () => void;
  isMaximized: () => Promise<boolean>;
  onMaximizedChange: (listener: (maximized: boolean) => void) => () => void;
}

declare global {
  interface Window {
    ravenDesktop?: DesktopBridge;
  }
}

interface DesktopWindowFrameProps {
  children: ReactNode;
  libraryName?: string;
  isAdmin?: boolean;
  lightboxOpen?: boolean;
  onLibraryAction?: (kind: "open" | "merge") => void;
}

/** Adds the frameless window controls only inside the Electron desktop app. */
export function DesktopWindowFrame({ children, libraryName, onLibraryAction, isAdmin = false, lightboxOpen = false }: DesktopWindowFrameProps) {
  const desktop = window.ravenDesktop;
  const switcherRef = useRef<HTMLDivElement>(null);
  const [maximized, setMaximized] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [libraries, setLibraries] = useState<LibraryAdminResponse | null>(null);
  const [loadingLibraries, setLoadingLibraries] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [error, setError] = useState("");

  const loadLibraries = useCallback(async () => {
    if (!desktop || !isAdmin) return;
    setLoadingLibraries(true);
    setError("");
    try {
      setLibraries(await api<LibraryAdminResponse>("/api/admin/libraries", {
        headers: { "X-Raven-Admin": "1" },
        cache: "no-store",
      }));
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "无法读取素材库列表");
    } finally {
      setLoadingLibraries(false);
    }
  }, [desktop, isAdmin]);

  useEffect(() => {
    if (!desktop) return;
    void desktop.isMaximized().then(setMaximized);
    return desktop.onMaximizedChange(setMaximized);
  }, [desktop]);

  useEffect(() => {
    if (!menuOpen) return;
    const closeOutside = (event: PointerEvent): void => {
      if (switcherRef.current && !switcherRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("pointerdown", closeOutside);
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      window.removeEventListener("pointerdown", closeOutside);
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [menuOpen]);

  if (!desktop) return children;
  const isMac = desktop.platform === "darwin";

  const activateLibrary = async (profileId: string): Promise<void> => {
    if (switchingId) return;
    setSwitchingId(profileId);
    setMenuOpen(false);
    setError("");
    try {
      await activateLibraryAndWait(profileId);
      await loadLibraries();
      setSwitchingId(null);
    } catch (switchError) {
      setError(switchError instanceof Error ? switchError.message : "切换素材库失败");
      setSwitchingId(null);
    }
  };

  return (
    <div className={`desktop-window-shell${isMac ? " is-macos" : ""}${lightboxOpen ? " has-lightbox" : ""}`}>
      <header className="desktop-window-bar" aria-label="桌面窗口控制">
        {isAdmin && (
          <div className="desktop-library-switcher" ref={switcherRef}>
            <button
              type="button"
              className="desktop-library-trigger"
              aria-label="切换素材库"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              disabled={Boolean(switchingId)}
              onClick={() => {
                const nextOpen = !menuOpen;
                setMenuOpen(nextOpen);
                if (nextOpen) void loadLibraries();
              }}
            >
              <span className="desktop-library-copy">
                <strong>{switchingId ? "正在切换…" : libraryName ?? "选择素材库"}</strong>
              </span>
              <ChevronDown size={14} aria-hidden="true" />
            </button>
            {menuOpen && (
              <div className="desktop-library-menu" role="menu" aria-label="素材库">
                {onLibraryAction && <>
                  <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onLibraryAction("open"); }}>打开已有素材库…</button>
                  <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onLibraryAction("merge"); }}>合并其他库到当前库…</button>
                </>}
                {loadingLibraries && <p className="desktop-library-message">正在读取素材库…</p>}
                {libraries?.profiles.map((profile) => (
                  <button
                    key={profile.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={profile.active}
                    disabled={profile.active || !profile.available || Boolean(switchingId)}
                    title={profile.path ?? "路径未配置"}
                    onClick={() => void activateLibrary(profile.id)}
                  >
                    <span>
                      <strong>{profile.name}</strong>
                      <small>{profile.engine === "vault-v1" ? "Vault-V1" : "Eagle"} · {profile.path ?? "路径未配置"}</small>
                    </span>
                    {profile.active ? <Check size={14} aria-label="当前素材库" /> : !profile.available ? <small>不可用</small> : null}
                  </button>
                ))}
                {!loadingLibraries && libraries?.profiles.length === 0 && <p className="desktop-library-message">没有可用素材库</p>}
                {error && <p className="desktop-library-error" role="alert">{error}</p>}
              </div>
            )}
          </div>
        )}
        {error && !menuOpen && <span className="desktop-window-error" role="status">{error}</span>}
        <div className="desktop-window-drag-space" aria-hidden="true" />
        {!isMac && (
          <div className="desktop-window-actions">
            <button type="button" aria-label="最小化" title="最小化" onClick={() => desktop.minimize()}><Minus size={15} /></button>
            <button type="button" aria-label={maximized ? "还原" : "最大化"} title={maximized ? "还原" : "最大化"} onClick={() => desktop.toggleMaximize()}>
              {maximized ? <Copy size={12} /> : <Square size={12} />}
            </button>
            <button type="button" className="desktop-window-close" aria-label="关闭窗口" title="关闭窗口" onClick={() => desktop.close()}><X size={16} /></button>
          </div>
        )}
      </header>
      <div className="desktop-window-content">{children}</div>
    </div>
  );
}
