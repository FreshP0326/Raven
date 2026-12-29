import "./network-settings.css";
import { ExternalTools, type ToolTask } from "./ExternalTools";
import { OfflineHelp } from "./OfflineHelp";
import "./security-access.css";
import "./site-accounts.css";
import "./remote-access.css";
import "./vault-recovery.css";
import { SavedContext } from "../settings-save";
import type { ThumbnailWidth } from "../../server/thumbnail-size";
import type { ThumbnailBackground } from "../thumbnail-preferences";
import type { GalleryItem, MediaAccess } from "../types";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentType } from "react";
import {
  Bell, Info, Wrench,
  Compass,
  Database,
  Eye,
  Keyboard,
  Images, RefreshCw, Import,
  Search,
  Settings,
  Shield,
  Sliders,
  X,
  ScanSearch,
  Network,
  KeyRound,
  Globe,
} from "lucide-react";
import {
  SETTINGS_GROUP_LABELS,
  getVisibleSettingsSections,
  resolveActiveSettingsSection,
} from "../settings-sections";
import { searchSettings, type SettingsHit } from "../settings-search";
import { revealSetting } from "./reveal-setting";
import type { ChromeHideMode } from "../chrome-layout";
import type { NotificationPreferences } from "../notifications";
import type { SettingsSectionGroup, SettingsSectionId, SettingsSectionMeta } from "../settings-sections";
import type { ShortcutBinding } from "../shortcuts";
import type { ColorMode, Theme, ThemePresetId, ThemeTransitionOrigin } from "../theme";
import type { ControlPreferences, PreviewPreferences, SidebarDoubleClickAction, UiScale } from "../ui-preferences";
import { ControlsSettingsPanel } from "./ControlsSettingsPanel";
import { GeneralSettingsPanel } from "./GeneralSettingsPanel";
import { NotificationsSettingsPanel } from "./NotificationsSettingsPanel";
import { PreviewSettingsPanel } from "./PreviewSettingsPanel";
import type { SetupCenterResponse } from "./SetupCenterPanel";

const AboutPanel = lazy(() => import("./AboutPanel"));
const ThumbnailSettingsPanel = lazy(() => import("./ThumbnailSettingsPanel").then((m) => ({ default: m.ThumbnailSettingsPanel })));
const SyncSettingsPanel = lazy(() => import("./SyncSettingsPanel").then((m) => ({ default: m.SyncSettingsPanel })));
const SimilaritySettingsPanel = lazy(() => import("./SimilaritySettingsPanel").then((m) => ({ default: m.SimilaritySettingsPanel })));
const IndexSettingsPanel = lazy(() => import("./IndexManager").then((m) => ({ default: m.IndexSettingsPanel })));
const ShortcutsSettingsPanel = lazy(() => import("./ShortcutsSettingsPanel").then((m) => ({ default: m.ShortcutsSettingsPanel })));
const SecuritySettingsPanel = lazy(() => import("./SecuritySettingsPanel").then((m) => ({ default: m.SecuritySettingsPanel })));
const NetworkSettingsPanel = lazy(() => import("./NetworkSettingsPanel").then((m) => ({ default: m.NetworkSettingsPanel })));
const SiteAccountsSettingsPanel = lazy(() => import("./SiteAccountsSettingsPanel").then((m) => ({ default: m.SiteAccountsSettingsPanel })));
const RemoteAccessSettingsPanel = lazy(() => import("./RemoteAccessSettingsPanel").then((m) => ({ default: m.RemoteAccessSettingsPanel })));
const SetupCenterPanel = lazy(() => import("./SetupCenterPanel").then((m) => ({ default: m.SetupCenterPanel })));
const QrCode = lazy(() => import("./QrCode").then((m) => ({ default: m.QrCode })));

interface SettingsModalProps {
  onSubscribe?: () => void;
  thumbnailWidth: ThumbnailWidth | null;
  thumbnailBackground: ThumbnailBackground;
  onThumbnailWidthChange: (width: ThumbnailWidth) => void;
  onThumbnailBackgroundChange: (background: ThumbnailBackground) => void;
  thumbnailSamples: GalleryItem[];
  mediaAccess: MediaAccess | null;
  syncProfileId?: string;
  syncProfileName?: string;
  toolTask?: ToolTask;
  isAdmin: boolean;
  theme: Theme;
  colorMode: ColorMode;
  onColorModeChange: (mode: ColorMode, origin?: ThemeTransitionOrigin) => void;
  themePreset: ThemePresetId;
  onThemePresetChange: (preset: ThemePresetId, origin?: ThemeTransitionOrigin) => void;
  uiScale: UiScale;
  onUiScaleChange: (scale: UiScale) => void;
  showSidebarCounts: boolean;
  onShowSidebarCountsChange: (show: boolean) => void;
  chromeHideMode: ChromeHideMode;
  onChromeHideModeChange: (mode: ChromeHideMode) => void;
  sidebarDoubleClickAction: SidebarDoubleClickAction;
  onSidebarDoubleClickActionChange: (action: SidebarDoubleClickAction) => void;
  controls: ControlPreferences;
  onControlsChange: (next: ControlPreferences) => void;
  preview: PreviewPreferences;
  onPreviewChange: (next: PreviewPreferences) => void;
  shortcutBindings: ShortcutBinding[];
  onShortcutBindingsChange: (next: ShortcutBinding[]) => void;
  notifications: NotificationPreferences;
  onNotificationsChange: (next: NotificationPreferences) => void;
  shareFilter?: import("../types").ShareTarget;
  initialSection?: SettingsSectionId;
  onOpenWizard?: (data: SetupCenterResponse) => void;
  onClose: () => void;
  onLibraryChanged?: () => void | Promise<void>;
  onSignedOut: () => void;
}

const SECTION_ICONS: Record<SettingsSectionId, ComponentType<{ size?: number; strokeWidth?: number }>> = {
  about: Info,
  setup: Compass,
  thumbnails: Images,
  general: Settings,
  conversion: Import,
  controls: Sliders,
  preview: Eye,
  shortcuts: Keyboard,
  notifications: Bell,
  index: Database,
  sync: RefreshCw,
  similarity: ScanSearch,
  network: Network,
  sites: KeyRound,
  tools: Wrench,
  remote: Globe,
  security: Shield,
};

const GROUP_ORDER: readonly SettingsSectionGroup[] = ["basic", "interaction", "system"];

export function SettingsModal({
  onSubscribe,
  thumbnailWidth, thumbnailBackground, onThumbnailWidthChange, onThumbnailBackgroundChange, thumbnailSamples, mediaAccess,
  isAdmin,
  syncProfileId, syncProfileName, toolTask,
  theme,
  colorMode,
  onColorModeChange,
  themePreset,
  onThemePresetChange,
  uiScale,
  onUiScaleChange,
  showSidebarCounts,
  onShowSidebarCountsChange,
  chromeHideMode,
  onChromeHideModeChange,
  sidebarDoubleClickAction,
  onSidebarDoubleClickActionChange,
  controls,
  onControlsChange,
  preview,
  onPreviewChange,
  shortcutBindings,
  onShortcutBindingsChange,
  notifications,
  onNotificationsChange,
  shareFilter,
  initialSection = "general",
  onOpenWizard,
  onClose: closeModal,
  onLibraryChanged,
  onSignedOut,
}: SettingsModalProps) {
  const visibleSections = useMemo(() => getVisibleSettingsSections(isAdmin), [isAdmin]);
  const [selectedId, selectSection] = useState<SettingsSectionId>(initialSection);
  const [networkState, setNetworkState] = useState<"clean" | "dirty" | "saving">("clean");
  const mayLeave = useCallback(() => networkState === "clean" ||
    (networkState === "dirty" && window.confirm("网络设置尚未保存，放弃更改？")), [networkState]);
  const onClose = useCallback(() => { if (mayLeave()) closeModal(); }, [mayLeave, closeModal]);
  function setSelectedId(id: SettingsSectionId) {
    if (id === selectedId) return true;
    if (!mayLeave()) return false;
    setNetworkState("clean");
    selectSection(id);
    return true;
  }
  useEffect(() => {
    selectSection(initialSection);
    setNetworkState("clean");
  }, [initialSection]);
  const [savedAt, setSavedAt] = useState(0);
  const markSaved = useCallback(() => setSavedAt(Date.now()), []);
  useEffect(() => {
    if (!savedAt) return;
    const timer = setTimeout(() => setSavedAt(0), 1600);
    return () => clearTimeout(timer);
  }, [savedAt]);
  const [toolCount, setToolCount] = useState(0);
  const [searchQuery, setSearchQuery] = useState("");
  const [restoreDialogOpen, setRestoreDialogOpen] = useState(false);
  const [shortcutRecording, setShortcutRecording] = useState(false);
  const modalRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const backdropPointerDownRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  const [selectedHit, setSelectedHit] = useState<SettingsHit>();
  const results = useMemo(
    () => searchSettings(visibleSections, searchQuery),
    [visibleSections, searchQuery],
  );

  const activeSection = useMemo(
    () => resolveActiveSettingsSection(visibleSections, selectedId),
    [visibleSections, selectedId],
  );

  const groupedSections = useMemo(() => {
    const groups: Array<{ group: SettingsSectionGroup; items: SettingsSectionMeta[] }> = [];
    for (const group of GROUP_ORDER) {
      const items = visibleSections.filter((section) => section.group === group);
      if (items.length > 0) groups.push({ group, items });
    }
    return groups;
  }, [visibleSections]);

  useEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [activeSection.id]);

  const searching = Boolean(searchQuery.trim());
  useEffect(() => {
    modalRef.current?.querySelector(".settings-nav-item.is-active")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeSection.id, searching]);

  useEffect(() => {
    const root = contentRef.current;
    if (root && selectedHit?.section.id === activeSection.id) return revealSetting(root, selectedHit);
  }, [selectedHit, activeSection.id]);

  function openHit(hit: SettingsHit) {
    if (!setSelectedId(hit.section.id)) return;
    setSelectedHit({ ...hit });
  }

  useEffect(() => {
    if (activeSection.id !== "index") setRestoreDialogOpen(false);
    if (activeSection.id !== "shortcuts") setShortcutRecording(false);
  }, [activeSection.id]);

  useEffect(() => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    (searchInputRef.current ?? modalRef.current)?.focus();
    return () => {
      if (previousFocusRef.current?.isConnected) previousFocusRef.current.focus();
      previousFocusRef.current = null;
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (shortcutRecording || modalRef.current?.querySelector("dialog[open]")) return;
      if (event.key === "Tab" && !restoreDialogOpen) {
        const container = modalRef.current;
        if (!container) return;
        const focusable = [...container.querySelectorAll<HTMLElement>(
          'summary, button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        )].filter((el) => el.offsetParent !== null);
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (!container.contains(document.activeElement)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (event.key === "Escape") {
        if (restoreDialogOpen) return;
        const active = document.activeElement;
        if (active === searchInputRef.current && searchQuery) {
          event.preventDefault();
          setSelectedHit(undefined);
          setSearchQuery("");
          return;
        }
        if (active instanceof HTMLTextAreaElement) {
          return;
        }
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
          return;
        }
        event.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, restoreDialogOpen, searchQuery, shortcutRecording]);

  const ActiveIcon = SECTION_ICONS[activeSection.id];

  return (
    <div
      className="settings-backdrop"
      onPointerDown={(event) => {
        event.stopPropagation();
        backdropPointerDownRef.current = event.target === event.currentTarget;
      }}
      onPointerUp={(event) => event.stopPropagation()}
      onClick={(event) => {
        const startedOnBackdrop = backdropPointerDownRef.current;
        backdropPointerDownRef.current = false;
        if (!restoreDialogOpen && startedOnBackdrop && event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={modalRef} className="settings-modal" role="dialog" aria-modal="true" aria-label="设置" tabIndex={-1}>
        <aside className="settings-sidebar" aria-label="设置导航">
          <div className="settings-search">
            <Search size={14} aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(event) => {
                setSelectedHit(undefined);
                setSearchQuery(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && results[0]) openHit(results[0]);
              }}
              placeholder="搜索"
              aria-label="搜索设置"
            />
            {searchQuery ? (
              <button
                type="button"
                className="settings-search-clear"
                onClick={() => {
                  setSelectedHit(undefined);
                  setSearchQuery("");
                  searchInputRef.current?.focus();
                }}
                aria-label="清除搜索"
              >
                <X size={13} />
              </button>
            ) : (
              <kbd aria-hidden="true">/</kbd>
            )}
          </div>

          <nav className="settings-nav scrollbar-fade" aria-label={searching ? "设置搜索结果" : "设置分类"}>
            {searching ? (
              results.length ? results.map((hit) => {
                const { section, label, tab } = hit;
                const Icon = SECTION_ICONS[section.id];
                const current = activeSection.id === section.id && selectedHit?.label === label;
                const path = section.label === label ? SETTINGS_GROUP_LABELS[section.group]
                  : tab && tab !== label ? `${section.label} › ${tab}` : section.label;
                return (
                  <button key={section.id + label} type="button"
                    className={`settings-nav-item settings-search-result${current ? " is-active" : ""}`}
                    aria-current={current ? "location" : undefined} onClick={() => openHit(hit)}>
                    <Icon size={15} strokeWidth={1.85} />
                    <span>{label}<small>{path}</small></span>
                  </button>
                );
              }) : <div className="settings-nav-empty">未找到匹配的设置</div>
            ) : (
              groupedSections.map(({ group, items }) => (
                <div key={group} className="settings-nav-group">
                  <div className="settings-nav-group-label">{SETTINGS_GROUP_LABELS[group]}</div>
                  {items.map((section) => {
                    const Icon = SECTION_ICONS[section.id];
                    const isActive = section.id === activeSection.id;
                    return (
                      <button
                        key={section.id}
                        type="button"
                        className={`settings-nav-item${isActive ? " is-active" : ""}`}
                        aria-current={isActive ? "page" : undefined}
                        onClick={() => setSelectedId(section.id)}
                      >
                        <Icon size={15} strokeWidth={1.85} />
                        <span>{section.label}</span>{section.id === "tools" && toolCount > 0 && <span className="tool-warn">{toolCount}</span>}
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </nav>
        </aside>

        <section className="settings-main">
          <header className="settings-header">
            <div className="settings-breadcrumb" aria-label="当前设置位置">
              <span>设置</span>
              <span className="settings-breadcrumb-sep" aria-hidden="true">/</span>
              <strong>{activeSection.label}</strong>
              {activeSection.id === "network" ? (
                <span className="sync-scope" role="status">
                  {networkState === "saving" ? "保存中…" : networkState === "dirty" ? "未保存" : "手动保存"}
                </span>
              ) : activeSection.id !== "about" && (
                <span className={`pref-pill${savedAt ? " is-saved" : ""}`} role="status">● {savedAt ? "已保存" : "自动保存"}</span>
              )}
            </div>
            <div className="maintenance-actions">
            <OfflineHelp chapter={activeSection.id === "tools" ? "tools" : undefined}/>
            <button
              type="button"
              className="settings-close"
              onClick={onClose}
              aria-label="关闭设置"
              title="关闭设置 (Esc)"
            >
              <X size={17} />
            </button></div>
          </header>

          <div ref={contentRef} className="settings-content scrollbar-fade">
            <div className="settings-body" key={activeSection.id}>
              <SavedContext.Provider value={markSaved}>
                <Suspense fallback={null}>
                {activeSection.id === "about" ? (
                  <AboutPanel />
                ) : activeSection.id === "setup" && isAdmin ? (
                  <SetupCenterPanel
                    onNavigateSection={(id) => setSelectedId(id)}
                    onOpenWizard={onOpenWizard}
                  />
                ) : activeSection.id === "thumbnails" ? (
                  <ThumbnailSettingsPanel width={thumbnailWidth} background={thumbnailBackground} onApply={onThumbnailWidthChange} onBackgroundChange={onThumbnailBackgroundChange} samples={thumbnailSamples} mediaAccess={mediaAccess} />
                ) : activeSection.id === "general" ? (
                  <GeneralSettingsPanel
                    theme={theme}
                    colorMode={colorMode}
                    onColorModeChange={onColorModeChange}
                    themePreset={themePreset}
                    onThemePresetChange={onThemePresetChange}
                    uiScale={uiScale}
                    onUiScaleChange={onUiScaleChange}
                    showSidebarCounts={showSidebarCounts}
                    onShowSidebarCountsChange={onShowSidebarCountsChange}
                    chromeHideMode={chromeHideMode}
                    onChromeHideModeChange={onChromeHideModeChange}
                    isAdmin={isAdmin}
                  />
                ) : activeSection.id === "controls" ? (
                  <ControlsSettingsPanel
                    sidebar={sidebarDoubleClickAction} onSidebar={onSidebarDoubleClickActionChange}
                    controls={controls}
                    onChange={onControlsChange}
                  />
                ) : activeSection.id === "preview" ? (
                  <PreviewSettingsPanel
                    preview={preview}
                    onChange={onPreviewChange}
                  />
                ) : activeSection.id === "shortcuts" ? (
                  <ShortcutsSettingsPanel
                    bindings={shortcutBindings}
                    onChange={onShortcutBindingsChange}
                    onRecordingChange={setShortcutRecording}
                    searchTarget={selectedHit}
                  />
                ) : activeSection.id === "notifications" ? (
                  <NotificationsSettingsPanel
                    notifications={notifications}
                    onChange={onNotificationsChange}
                  />
                ) : activeSection.id === "security" && isAdmin ? (
                  <SecuritySettingsPanel
                    shareFilter={shareFilter}
                    onSignedOut={onSignedOut}
                    renderQr={(url, label) => <QrCode value={url} label={label} size={104} padding={8} />}
                  />
                ) : activeSection.id === "network" && isAdmin ? (
                  <NetworkSettingsPanel onStateChange={setNetworkState} />
                ) : activeSection.id === "tools" && isAdmin ? (
                  <ExternalTools task={toolTask} onCount={setToolCount}/>
                ) : activeSection.id === "sites" && isAdmin ? (
                  <SiteAccountsSettingsPanel onSubscribe={onSubscribe ? () => { onClose(); onSubscribe(); } : undefined} onNavigateSection={(id) => setSelectedId(id)} />
                ) : activeSection.id === "remote" && isAdmin ? (
                  <RemoteAccessSettingsPanel onNavigateSection={(id) => setSelectedId(id)} />
                ) : activeSection.id === "similarity" && isAdmin ? (
                  <SimilaritySettingsPanel />
                ) : (activeSection.id === "sync" || activeSection.id === "conversion") && isAdmin ? (
                  <SyncSettingsPanel profileName={syncProfileName} onNavigate={setSelectedId} onTools={() => setSelectedId("tools")} key={syncProfileId} profileId={syncProfileId} onImported={onLibraryChanged} conversion={activeSection.id === "conversion"} />
                ) : activeSection.id === "index" && isAdmin ? (
                  <IndexSettingsPanel onRestoreDialogChange={setRestoreDialogOpen} onLibraryChanged={onLibraryChanged} />
                ) : (
                  <div className="settings-section-block">
                    <h2 className="settings-section-heading">{activeSection.label}</h2>
                    <div className="settings-card settings-placeholder-card">
                      <div className="settings-placeholder-row">
                        <span className="settings-placeholder-icon" aria-hidden="true">
                          <ActiveIcon size={17} strokeWidth={1.85} />
                        </span>
                        <div className="settings-placeholder-copy">
                          <strong>{activeSection.label}设置</strong>
                          <p>{activeSection.description}</p>
                        </div>
                        <span className="settings-placeholder-badge">待配置</span>
                      </div>
                    </div>
                  </div>
                )}
                </Suspense>
              </SavedContext.Provider>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
