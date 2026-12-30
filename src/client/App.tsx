import "./components/setup-center.css";
import { CreatorTree } from "./components/CreatorTree";
import "./components/quick-classify.css";
import "./components/share-landing.css";
import {ContextMenu,Divider,Row,SelectionHeader,QuickBar} from "./components/ContextMenu";
import {FolderContext,FolderStyleContext,FolderPalette,folderCommand} from "./components/FolderMenu";
import { ShareDialog, ShareRow, type ShareAction } from "./components/ShareDialog";
import type { ShareTarget } from "./types";
import type { CreatorEdit } from "./components/CreatorRows";

import {useMenuDetails,MediaRows} from "./components/MediaMenu";
import {creatorAction,exportZip,scopeItems} from "./menu-actions";
import {collectFromFileList} from "./import/collector";
import { useCompareDecision } from "./useCompareDecision";
import { RavenMark } from "./components/RavenMark";
import { FirstImport } from "./components/ImportButton";
import { isImageVisualItem } from "./visual-item";
import {
  DEFAULT_GALLERY_DISPLAY_PREFERENCES,
  INSPECTOR_OPEN_STORAGE_KEY,
  defaultSortOrderFor,
  normalizeSortAndOrder,
  readGalleryDisplayPreferences,
  writeGalleryDisplayPreferences,
  type GalleryDisplayPreferences,
} from "./gallery-display";
import type { CreatorDetail } from "../server/vault/index";
import { galleryPageParams } from "./gallery-query";
import { useScreening } from "./useScreening";
import type { ConfirmDialogState } from "./components/TrashConfirmDialog";
import { firstPageCache, cacheFirstPage } from "./gallery-cache";
import { useGlobalShortcuts } from "./useGlobalShortcuts";
import { findFolder, findFolderTrail } from "./folders";
import { SidebarResize } from "./components/SidebarResize";
import { useViewerPreferences } from "./useViewerPreferences";
import { useMobileDrawers } from "./useMobileDrawers";
import { useClipboardImport } from "./useClipboardImport";
import { ReadFeedButton } from "./components/ReadFeedButton";
import { useCreatorDirectory } from "./useCreatorDirectory";
import { creatorParams, type CreatorSelection } from "./creator-selection";
import { editBatch, patchItemDetailsCache, restoreChanges, setBatchPreviousSupport, snapshots } from "./organize";
import { useOpenPresence, usePresence, useSlidingIndicator } from "./motion";
import {
  buildBootstrapSearchParams,
  persistLastSearchKey,
  readSavedSearchForBootstrap,
  searchStorageKeyFor,
  type SavedSearchState,
} from "./bootstrap-state";
import { createResilientPoller } from "./resilient-poll";
import { collectSelectAllItems } from "./select-all";
import { markStartup } from "./startup";
import { Activity, lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FocusEvent as ReactFocusEvent } from "react";
import {
  BookCopy,
  ChevronsDown,
  ChevronsUp,
  CloudUpload,
  Eye,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Library,
  Palette,
  Pencil,
  Sparkles,
  SquareCheck,
  Zap,
  AlertTriangle,
  CheckCircle2,
  Columns2,
  Folder as FolderIcon,
  UserRound,
  FolderUp,
  RotateCcw,
  Settings as SettingsIcon,
  Trash2,
  X,
  Images,
  Globe2,
  Download,
  ListTodo,
  ShieldCheck,
} from "lucide-react";
import {
  ApiError,
  api,
  deleteFolder,
  dismissTrashJob,
  fetchSimilaritySettings,
  fetchTagsOverview,
  fetchTrashJobStatus,
  moveItemsToFolder,
  moveItemsToTrash,
  restoreItemsFromTrash,
  moveFolderToParent,
  pauseTrashJob,
  renameFolder,
  resumeTrashJob,
  startSimilarityScan,
  stopTrashJob,
  triggerIndexSync,
} from "./api";
import type { TrashJobSnapshot } from "./api";
import {
  AUTO_HIDE_DELAY_MS,
  SIDEBAR_COLLAPSED_STORAGE_KEY,
  TOPBAR_HIDDEN_STORAGE_KEY,
  createMobileScrollHideState,
  readBooleanFlag,
  readChromeHideMode,
  resolveWidescreenChrome,
  shouldHoldAutoRevealedBar,
  stepMobileScrollAutoHide,
  useIsWidescreen,
  writeBooleanFlag,
  writeChromeHideMode,
} from "./chrome-layout";
import type { ChromeHideMode } from "./chrome-layout";
import { FolderTree } from "./components/FolderTree";
import type { LibraryAction } from "./components/LibraryTransferDialog";
import { DesktopWindowFrame } from "./components/DesktopWindowFrame";
import { SelectionIsland } from "./components/SelectionIsland";
import { Gallery } from "./components/Gallery";
import { SimilarityMonitor } from "./components/SimilarityMonitor";
import { collectFromDrop, dragHasExternalFiles } from "./import/collector";
import { canCopyImage, copyImage } from "./copy-image";
import { LinkProgress } from "./components/LinkProgress";
import { type CollectionDraft } from "./import/collection";
import type { CollectionReceipt } from "./import/useMediaImport";
import type { CollectWarning, ImportEntry } from "./import/types";
import { useMediaImport } from "./import/useMediaImport";
import type { SetupCenterResponse } from "./components/SetupCenterPanel";
import type { SettingsSectionId } from "./settings-sections";
import { StatusBar } from "./components/StatusBar";
import { SubfolderGallery } from "./components/SubfolderGallery";
import { TopBar } from "./components/TopBar";
import { deriveIndexSyncActivity, notifySyncActivityChanged, SYNC_ACTIVITY_EVENT } from "./sync-status";
import type { CreatorActivity } from "../server/vault/index";
import { useTheme } from "./theme";
import {
  formatKeyLabel,
  isEditableElement,
  isMacPlatform,
  matchesShortcut,
  matchesWhen,
} from "./shortcuts";
import { clearItemDetailsCache, itemDetailsCache } from "./item-details-cache";
import { detectClientMediaTier, mediaUrl } from "./media";
import { authScopeKey } from "./auth-scope";
import {
  dragCarriesInternalMove,
  folderDescendantIds,
  itemMoveSourceFolderId,
  planMove,
  readInternalDrag,
  resolveItemDragIds,
  writeInternalDrag,
} from "./drag-move";
import type { InternalDrag, MoveOperation } from "./drag-move";
import type {
  ActiveFilter,
  BatchMetadataUpdateItem,
  BootstrapResponse,
  Folder,
  GalleryEmptyStateAction,
  GalleryItem,
  GallerySort,
  GallerySortOrder,
  HealthResponse,
  ItemDetails,
  ItemPage,
  LibraryResponse,
  MediaAccess,
  ShapeCounts,
  ShapeCountsResponse,
  ShapeFilterKey,
  TagSummary,
  TagsOverviewResponse,
  ViewMode,
} from "./types";

const CreatorCenter = lazy(() => import("./components/CreatorCenter").then(m => ({ default: m.CreatorCenter })));
const OnlineGallery = lazy(() => import("./components/OnlineGallery").then(m => ({ default: m.OnlineGallery })));
const Lightbox = lazy(() => import("./components/Lightbox").then((module) => ({ default: module.Lightbox })));
const CompareView = lazy(() => import("./components/CompareView").then((module) => ({ default: module.CompareView })));
const SettingsModal = lazy(() =>
  import("./components/SettingsModal").then((module) => ({ default: module.SettingsModal })),
);
const FirstRunWizard = lazy(() =>
  import("./components/FirstRunWizard").then((module) => ({ default: module.FirstRunWizard })),
);
const ItemInspectorPanel = lazy(() =>
  import("./components/ItemInspectorPanel").then((module) => ({ default: module.ItemInspectorPanel })),
);
const TagManagerModal = lazy(() =>
  import("./components/TagManagerModal").then((module) => ({ default: module.TagManagerModal })),
);
const MobileBrowsePanel = lazy(() =>
  import("./components/MobileBrowsePanel").then((module) => ({ default: module.MobileBrowsePanel })),
);
const MoveTargetDialog = lazy(() =>
  import("./components/MoveTargetDialog").then((module) => ({ default: module.MoveTargetDialog })),
);
const loadCreatorProfile = () => import("./components/CreatorProfile");
const CreatorProfile = lazy(() => loadCreatorProfile().then(module => ({ default: module.CreatorProfile })));
function preloadCreatorProfile() {
  void loadCreatorProfile().catch(() => { /* Let React handle import errors on selection. */ });
}
const CanvasRows = lazy(() => import("./components/CanvasRows").then(m => ({ default: m.CanvasRows })));
const CreatorRows = lazy(() => import("./components/CreatorRows").then(m => ({ default: m.CreatorRows })));
const CreatorEditor = lazy(() =>
  import("./components/CreatorRows").then((module) => ({ default: module.CreatorEditor })),
);
const QuickClassifyDialog = lazy(() =>
  import("./components/QuickClassifyDialog").then((module) => ({ default: module.QuickClassifyDialog })),
);
const LibraryTransferDialog = lazy(() =>
  import("./components/LibraryTransferDialog").then((module) => ({ default: module.LibraryTransferDialog })),
);
const TrashConfirmDialog = lazy(() =>
  import("./components/TrashConfirmDialog").then((module) => ({ default: module.TrashConfirmDialog })),
);
const TrashProgress = lazy(() =>
  import("./components/TrashProgress").then((module) => ({ default: module.TrashProgress })),
);
const CollectionPanel = lazy(() =>
  import("./components/CollectionPanel").then((module) => ({ default: module.CollectionPanel })),
);
const ImportProgress = lazy(() =>
  import("./components/ImportProgress").then((module) => ({ default: module.ImportProgress })),
);
const Login = lazy(() =>
  import("./components/Login").then((module) => ({ default: module.Login })),
);
const ShareLanding = lazy(() =>
  import("./components/ShareLanding").then((module) => ({ default: module.ShareLanding })),
);
const EMPTY_ID_SET: ReadonlySet<string> = new Set<string>();
const EMPTY_FOLDERS: Folder[] = [];
const MAX_TRASH_SELECTION = 50_000;

function randomSeed(): number {
  const values = new Uint32Array(1);
  crypto.getRandomValues(values);
  return values[0] & 0x7fffffff;
}

export default function App() {
  const { theme, colorMode, setColorMode, toggleTheme, themePreset, setThemePreset } = useTheme();
  const [quickPreviewMode, setQuickPreviewMode] = useState(false);
  const {
    uiScale, setUiScale, showSidebarCounts, setShowSidebarCounts,
    sidebarDoubleClickAction, setSidebarDoubleClickAction, controls, setControls,
    thumbnailWidth, thumbnailBackground, previewPrefs, setPreviewPrefs,
    shortcutBindings, setShortcutBindings, notificationPrefs, setNotificationPrefs,
    toast, setToast, notify, onThumbnailWidthChange, onThumbnailBackgroundChange,
  } = useViewerPreferences();
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const authenticatedRef = useRef(authenticated);
  authenticatedRef.current = authenticated;
  const [bootstrapError, setBootstrapError] = useState("");
  const [library, setLibrary] = useState<LibraryResponse | null>(null);
  const libraryRef = useRef<LibraryResponse | null>(library);
  libraryRef.current = library;
  const [items, setItems] = useState<GalleryItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [searchError, setSearchError] = useState<{ message: string; start?: number; end?: number } | null>(null);
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [folderSelection, setFolder] = useState<string | null>(null);
  const [center, setCenter] = useState<"tasks" | "discovery" | "convert" | "review" | "subscriptions" | null>(null);
  const [reviewCount,setReviewCount] = useState(0);
  const [taskUpdated, setTaskUpdated] = useState(0);
  const [creatorActivity, setCreatorActivity] = useState<CreatorActivity | null>(null);
  const [justFinishedSync, setJustFinishedSync] = useState(false);
  const [toolSource, setToolSource] = useState<{ profileId: string; id: number; title: string }>();
  const [settingsInitialSection, setSettingsInitialSection] = useState<SettingsSectionId | null>(null);
  const [setupCenter, setSetupCenter] = useState<SetupCenterResponse | null>(null);
  const [setupWizardOpen, setSetupWizardOpen] = useState(false);
  const [onlineGalleryRequested, setOnlineGalleryOpen] = useState(false);
  const onlineGalleryOpen = onlineGalleryRequested && library?.role === "admin";
  const [centerSection, setCenterSection] = useState<"import" | "maintenance">("import");
  const [artistLookupBusy, setArtistLookupBusy] = useState(false);
  const [creatorProfile, setCreatorProfile] = useState<string | null>(null);
  const [creatorSelection, setCreatorSelection] = useState<CreatorSelection>({ kind: "feed" });
  const [creatorTitle, setCreatorTitle] = useState("全部作品");
  const canBrowseCreators = library?.engine === "vault-v1" && library.role === "admin";
  const creatorMode = canBrowseCreators && creatorProfile === library.profileId;
  const creators = useCreatorDirectory(canBrowseCreators ? library.profileId : null, creatorMode, library?.contentRevision);
  const selectedCreatorId = creatorMode && creatorSelection.kind === "people" && creatorSelection.ids.length === 1
    ? creatorSelection.ids[0] : null;
  const selectedCreator = selectedCreatorId
    ? creators.directory?.creators.find((person) => person.id === selectedCreatorId)
    : undefined;
  const [groupWorks, setGroupWorks] = useState(false);
  const [openWork, setOpenWork] = useState<string | null>(null);
  const activeWork = creatorMode ? openWork : null;
  const creatorQuery = activeWork
    ? "workId=" + activeWork
    : [creatorParams(creatorMode ? creatorSelection : null), creatorMode && groupWorks ? "grouped=1" : ""]
        .filter(Boolean)
        .join("&");
  const folder = creatorMode ? null : folderSelection;
  useLayoutEffect(() => {
    setCenter(null);
    setCreatorProfile(null);
    setOpenWork(null);
    setReviewCount(0);
    setCreatorActivity(null);
    setJustFinishedSync(false);
    setCreatorSelection({ kind: "feed" });
  }, [library?.profileId, library?.role]);
  const [trashView, setTrashView] = useState(false);
  const openingOriginalIdsRef = useRef<Set<string>>(new Set());
  const folderRef = useRef(folder);
  folderRef.current = folder;
  const [selectedSort, setSort] = useState<GallerySort>("newest");
  const supportsPublication = library?.engine === "vault-v1";
  const sort = selectedSort === "published" && library?.engine === "eagle" ? "newest" : selectedSort;
  const [sortOrder, setSortOrder] = useState<GallerySortOrder>("desc");
  const [shuffleSeed, setShuffleSeed] = useState(randomSeed);
  const shuffleSeedRef = useRef(shuffleSeed);
  shuffleSeedRef.current = shuffleSeed;
  const [galleryDisplay, setGalleryDisplay] = useState<GalleryDisplayPreferences>(() => readGalleryDisplayPreferences());
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() => readBooleanFlag(INSPECTOR_OPEN_STORAGE_KEY));
  const inspectorOpenRef = useRef(inspectorOpen);
  inspectorOpenRef.current = inspectorOpen;
  const [focusedItemId, setFocusedItemId] = useState<string | null>(null);
  const focusedItemIdRef = useRef<string | null>(null);
  const [viewRefreshing, setViewRefreshing] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [libraryAction, setLibraryAction] = useState<LibraryAction | null>(null);
  const [contextMenu, setContextMenu] = useState<
    | ((
        | { kind: "root" }
        | { kind: "canvas";scroll:number }
        | { kind: "creator";id:string }
        | { kind: "library" }
        | { kind: "item"; id: string }
        | { kind: "folder"; id: string; name: string;expanded:boolean }
        | { kind: "creator-group"; id: string; name: string }
      ) & { x: number; y: number })
    | null
  >(null);
  const isWidescreen = useIsWidescreen();
  const [chromeHideMode, setChromeHideMode] = useState<ChromeHideMode>(() => readChromeHideMode());
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => readBooleanFlag(SIDEBAR_COLLAPSED_STORAGE_KEY));
  const sidebarCollapsedRef = useRef(sidebarCollapsed);
  sidebarCollapsedRef.current = sidebarCollapsed;
  const [topBarHidden, setTopBarHidden] = useState(() => readBooleanFlag(TOPBAR_HIDDEN_STORAGE_KEY));
  const [sidebarAutoOpen, setSidebarAutoOpen] = useState(false);
  const [topBarAutoOpen, setTopBarAutoOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const topBarRef = useRef<HTMLDivElement>(null);
  const sidebarPointerInsideRef = useRef(false);
  const topBarPointerInsideRef = useRef(false);
  const sidebarHideTimerRef = useRef<number | null>(null);
  const topBarHideTimerRef = useRef<number | null>(null);
  const settingsOpenRef = useRef(false);
  settingsOpenRef.current = settingsOpen;
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);
  const closeTrashDialog = useCallback(() => setConfirmDialog(null), []);
  const trashDialogOpen = confirmDialog !== null;
  const [similarityRefreshToken, setSimilarityRefreshToken] = useState(0);
  const [trashJob, setTrashJob] = useState<TrashJobSnapshot | null>(null);
  const [trashControlBusy, setTrashControlBusy] = useState(false);
  const trashControlBusyRef = useRef(false);
  const lastTrashJobRef = useRef<TrashJobSnapshot | null>(null);
  const lastTrashJobJsonRef = useRef("");
  const finalizedTrashJobIdRef = useRef<string | null>(null);
  const lastTrashLiveRefreshAtRef = useRef(0);
  const [loadError, setLoadError] = useState("");
  const [includeSubfolders, setIncludeSubfolders] = useState(
    () => readBooleanFlag("raven-include-subfolders"),
  );
  const [shapes, setShapes] = useState<ShapeFilterKey[]>([]);
  const [customShapeWidth, setCustomShapeWidth] = useState("");
  const [customShapeHeight, setCustomShapeHeight] = useState("");
  const [color, setColor] = useState("");
  const [colorAccuracy, setColorAccuracy] = useState(20);
  const [appliedColor, setAppliedColor] = useState("");
  const [appliedColorAccuracy, setAppliedColorAccuracy] = useState(20);
  const [viewMode, setViewMode] = useState<ViewMode>(
    () => {
      try {
        const value = localStorage.getItem("raven-view-mode");
        if (value === "adaptive" || value === "grid" || value === "list") return value;
      } catch { /* Storage may be disabled. */ }
      return "waterfall";
    },
  );
  const folderSearchInputRef = useRef<HTMLInputElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const loadedLibrarySyncAt = useRef<number | null | undefined>(undefined);
  const skipNextInitialLoad = useRef(false);
  const libraryTreeLoaded = useRef(false);
  const libraryTreeRequested = useRef(false);
  const itemsEditRevRef = useRef(0);
  const [treeState, setTreeState] = useState<"idle" | "loading" | "waiting" | "retry" | "failed" | "ready">("idle");
  const [shareDialog, setShareDialog] = useState<{ target: ShareTarget; quick: boolean } | null>(null);
  const [shareFilter, setShareFilter] = useState<ShareTarget>();
  const openShare: ShareAction = (target, mode) => {
    if (mode === "manage") {
      setShareFilter(target);
      setSettingsInitialSection("security");
      setSettingsModalOpen(true);
    } else setShareDialog({ target, quick: mode === "quick" });
  };
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const {
    sidebarOpen, setSidebarOpen, browsePanelOpen, setBrowsePanelOpen,
    openSidebar, openBrowsePanel, closeDrawers,
    handleDrawerPointerDown, handleDrawerPointerMove, handleDrawerPointerUp, cancelDrawerSwipe,
  } = useMobileDrawers(selectedIndex !== null || settingsModalOpen);
  const [tagManagerOpen, setTagManagerOpen] = useState(false);
  const railRef = useRef<HTMLElement>(null);
  useSlidingIndicator(railRef, ".rail-button.is-active", `${onlineGalleryOpen}:${center ?? "gallery"}:${centerSection}:${reviewCount}`);
  const creatorSwitchRef = useRef<HTMLDivElement>(null);
  useSlidingIndicator(creatorSwitchRef, "button.is-active", `${canBrowseCreators}:${creatorMode}`);
  const scrimPresence = useOpenPresence(sidebarOpen || browsePanelOpen, 150);
  const toastPresence = usePresence(toast, 150);
  const settingsPresence = useOpenPresence(settingsModalOpen, 150);
  const tagManagerPresence = useOpenPresence(tagManagerOpen, 150);
  const wizardPresence = useOpenPresence(setupWizardOpen, 150);
  const inspectorPresence = useOpenPresence(inspectorOpen, 150);
  const lightboxOriginRef = useRef<DOMRect | undefined>(undefined);
  const [inspectorIds, setInspectorIds] = useState<string[] | null>(null);
  const openInspector = useCallback((ids: string[]) => {
    setInspectorIds(ids);
    setInspectorOpen(true);
  }, []);
  const closeInspector = useCallback(() => {
    setInspectorOpen(false);
    setInspectorIds(null);
  }, []);
  const [compareAnchor, setCompareAnchor] = useState<GalleryItem | null>(null);
  const compareAnchorPresence = usePresence(compareAnchor, 150);
  const compareOrigin = useRef<DOMRect | undefined>(undefined);
  const [compareItems, setCompareItems] = useState<GalleryItem[] | null>(null);
  const [allTags, setAllTags] = useState<TagSummary[] | null>(null);
  const allTagsRef = useRef<TagSummary[] | null>(null);
  allTagsRef.current = allTags;
  const tagsLoadingRef = useRef(false);
  const tagRequest = useRef(0);
  const [mediaAccess, setMediaAccess] = useState<MediaAccess | null>(null);
  const libraryRequest = useRef(0);
  const sessionEpoch = useRef(0);
  const freshLibraryRequest = useRef<number | null>(null);
  const freshLibraryLoad = useRef<Promise<LibraryResponse | null> | null>(null);
  const healthRequest = useRef(0);
  const loadBootstrapRef = useRef<(() => Promise<void>) | null>(null);
  const pageRequest = useRef(0);
  const [initialCover, setInitialCover] = useState<Pick<CreatorDetail, "banner" | "bannerPosition"> & { creatorId: string }>();
  const pageAbort = useRef<AbortController | null>(null);
  const selectRequest = useRef<AbortController | null>(null);
  const folderDeletionPending = useRef(false);
  const loadedContentRevision = useRef<string | undefined>(undefined);
  const refreshAttemptRevision = useRef<string | undefined>(undefined);
  const [galleryAtTop, setGalleryAtTop] = useState(true);
  const canRefreshGallery = useRef(true);
  const restoredSearchKey = useRef<string | null>(null);
  const mediaAccessRefresh = useRef<Promise<MediaAccess | null> | null>(null);
  const latestMediaAccess = useRef<MediaAccess | null>(null);
  const mediaAccessRefreshedAt = useRef(0);
  const searchStorageKey = useMemo(() => {
    if (!library) return null;
    return searchStorageKeyFor(library);
  }, [library]);

  useEffect(() => {
    if (!canBrowseCreators) {
      setCreatorActivity(null);
      setJustFinishedSync(false);
      return;
    }
    const profileId = library.profileId;
    let since: number | undefined;
    let finishTimer: number | undefined;
    let wasRunning = false;
    let lastActivityJson = "";
    const poller = createResilientPoller({
      baseBackoffMs: 3_000,
      maxBackoffMs: 60_000,
      async poll(signal) {
        const activity = await api<CreatorActivity>(
          "/api/admin/creator-sync",
          {
            method: "POST",
            headers: { "x-raven-admin": "1" },
            signal,
            body: JSON.stringify({ profileId, action: "activity", since }),
          },
        );
        if (signal.aborted) return null;
        const nextActivityJson = JSON.stringify(activity);
        if (nextActivityJson !== lastActivityJson) {
          lastActivityJson = nextActivityJson;
          setCreatorActivity(activity);
          setReviewCount((prev) => (prev === activity.reviews ? prev : activity.reviews));
          setTaskUpdated((prev) => (prev === activity.updated ? prev : activity.updated));
        }
        const liveWork =
          activity.active ||
          Boolean(activity.sync?.running) ||
          Boolean(activity.conversion && activity.conversion.running > 0);
        if (liveWork) {
          wasRunning = true;
          window.clearTimeout(finishTimer);
          setJustFinishedSync(false);
        } else if (wasRunning) {
          wasRunning = false;
          if (!activity.sync?.paused && !activity.sync?.failed && activity.failed === 0) {
            setJustFinishedSync(true);
            window.clearTimeout(finishTimer);
            finishTimer = window.setTimeout(() => setJustFinishedSync(false), 4000);
          }
        }
        if (since === undefined) since = activity.updated;
        if (liveWork) return 1500;
        if (activity.pending > 0) return 3000;
        if (activity.updated > since && activity.failed)
          notify("import", "error", activity.failed + " 项同步或转换失败，可在同步记录中重试");
        since = activity.updated;
        return 15000;
      },
    });
    const triggerNow = () => poller.triggerNow();
    window.addEventListener(SYNC_ACTIVITY_EVENT, triggerNow);
    return () => {
      poller.stop();
      window.clearTimeout(finishTimer);
      window.removeEventListener(SYNC_ACTIVITY_EVENT, triggerNow);
    };
  }, [canBrowseCreators, library?.profileId, notify]);

  const prevCenterRef = useRef(center);
  useEffect(() => {
    if (prevCenterRef.current !== null && center === null) {
      notifySyncActivityChanged();
    }
    prevCenterRef.current = center;
  }, [center]);

  const [draggingFiles, setDraggingFiles] = useState(false);
  const draggingFilesPresence = useOpenPresence(draggingFiles, 150);
  const [collectingFiles, setCollectingFiles] = useState(false);
  const collectionPending = useRef(false);

  const [internalDrag, setInternalDrag] = useState<InternalDrag | null>(null);
  const internalDragRef = useRef<InternalDrag | null>(null);
  const restoreSidebarForDrag = useRef(false);
  const [classifyIds, setClassifyIds] = useState<string[] | null>(null);
  const [folderRevision, setFolderRevision] = useState(0);
  const [moveDialog, setMoveDialog] = useState<InternalDrag | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [isMoving, setIsMoving] = useState(false);
  const moving = useRef(false);

  useEffect(() => {
    setSelectedIds((prev) => (prev.size === 0 ? prev : new Set()));
    setSelectionMode(false);
    setContextMenu(null);
  }, [
    creatorQuery,
    creatorMode,
    folder,
    debouncedQuery,
    shapes,
    customShapeWidth,
    customShapeHeight,
    includeSubfolders,
    appliedColor,
    appliedColorAccuracy,
    sort,
    sortOrder,
    shuffleSeed,
    library?.profileId,
    library?.role,
  ]);

  const appPrefsMountedRef = useRef(false);
  useEffect(() => {
    if (appPrefsMountedRef.current) writeGalleryDisplayPreferences(galleryDisplay);
  }, [galleryDisplay]);

  useEffect(() => {
    if (appPrefsMountedRef.current) writeBooleanFlag(INSPECTOR_OPEN_STORAGE_KEY, inspectorOpen);
  }, [inspectorOpen]);

  useEffect(() => {
    if (appPrefsMountedRef.current) writeChromeHideMode(chromeHideMode);
  }, [chromeHideMode]);

  useEffect(() => {
    if (appPrefsMountedRef.current && !restoreSidebarForDrag.current) writeBooleanFlag(SIDEBAR_COLLAPSED_STORAGE_KEY, sidebarCollapsed);
  }, [sidebarCollapsed]);

  useEffect(() => {
    if (appPrefsMountedRef.current) writeBooleanFlag(TOPBAR_HIDDEN_STORAGE_KEY, topBarHidden);
  }, [topBarHidden]);
  useEffect(() => {
    appPrefsMountedRef.current = true;
  }, []);

  const clearSidebarHideTimer = useCallback(() => {
    if (sidebarHideTimerRef.current !== null) {
      window.clearTimeout(sidebarHideTimerRef.current);
      sidebarHideTimerRef.current = null;
    }
  }, []);

  const clearTopBarHideTimer = useCallback(() => {
    if (topBarHideTimerRef.current !== null) {
      window.clearTimeout(topBarHideTimerRef.current);
      topBarHideTimerRef.current = null;
    }
  }, []);

  const chrome = useMemo(
    () =>
      resolveWidescreenChrome({
        isWidescreen,
        mode: chromeHideMode,
        sidebarCollapsed,
        topBarHidden,
        sidebarAutoOpen,
        topBarAutoOpen,
        lightboxOpen: selectedIndex !== null,
        drawerOpen: sidebarOpen || browsePanelOpen,
      }),
    [
      browsePanelOpen,
      chromeHideMode,
      isWidescreen,
      selectedIndex,
      sidebarAutoOpen,
      sidebarCollapsed,
      sidebarOpen,
      topBarAutoOpen,
      topBarHidden,
    ],
  );

  const isWidescreenRef = useRef(isWidescreen);
  isWidescreenRef.current = isWidescreen;
  const isAutoChromeRef = useRef(chrome.isAutoMode);
  isAutoChromeRef.current = chrome.isAutoMode;
  const contextMenuRef = useRef(contextMenu);
  contextMenuRef.current = contextMenu;
  const mobileScrollHideRef = useRef(createMobileScrollHideState());

  const scheduleSidebarAutoHide = useCallback(() => {
    clearSidebarHideTimer();
    if (!isWidescreenRef.current || !isAutoChromeRef.current) return;
    sidebarHideTimerRef.current = window.setTimeout(() => {
      sidebarHideTimerRef.current = null;
      if (!isWidescreenRef.current || !isAutoChromeRef.current) return;
      const focusInside = Boolean(sidebarRef.current?.contains(document.activeElement));
      const hold = shouldHoldAutoRevealedBar({
        pointerInside: sidebarPointerInsideRef.current,
        focusInside,
        popoverOpen: contextMenuRef.current?.kind === "folder" || !!sidebarRef.current?.querySelector('.cg-pill [aria-expanded="true"]'),
        forcePinned: internalDragRef.current !== null || sidebarRef.current?.hasAttribute("data-resizing") === true,
      });
      if (!hold) setSidebarAutoOpen(false);
    }, AUTO_HIDE_DELAY_MS);
  }, [clearSidebarHideTimer]);

  const scheduleTopBarAutoHide = useCallback(() => {
    clearTopBarHideTimer();
    if (!isAutoChromeRef.current) return;
    topBarHideTimerRef.current = window.setTimeout(() => {
      topBarHideTimerRef.current = null;
      if (!isAutoChromeRef.current) return;
      const focusInside = Boolean(topBarRef.current?.contains(document.activeElement));
      const popoverOpen =
        settingsOpenRef.current || Boolean(topBarRef.current?.querySelector('[aria-expanded="true"]'));
      const hold = shouldHoldAutoRevealedBar({
        pointerInside: topBarPointerInsideRef.current,
        focusInside,
        popoverOpen,
        forcePinned: false,
      });
      if (!hold) setTopBarAutoOpen(false);
    }, AUTO_HIDE_DELAY_MS);
  }, [clearTopBarHideTimer]);

  const revealSidebarAuto = useCallback(() => {
    if (!isWidescreenRef.current || !isAutoChromeRef.current) return;
    clearSidebarHideTimer();
    setSidebarAutoOpen(true);
  }, [clearSidebarHideTimer]);

  const revealTopBarAuto = useCallback(() => {
    if (!isAutoChromeRef.current) return;
    clearTopBarHideTimer();
    setTopBarAutoOpen(true);
  }, [clearTopBarHideTimer]);

  const handleGalleryScrollTopChange = useCallback(
    (scrollTop: number) => {
      if (isWidescreenRef.current || !isAutoChromeRef.current) {
        mobileScrollHideRef.current = createMobileScrollHideState(scrollTop);
        return;
      }
      const { nextState, action } = stepMobileScrollAutoHide(mobileScrollHideRef.current, scrollTop);
      mobileScrollHideRef.current = nextState;
      if (action === "hide") {
        const focusInside = Boolean(topBarRef.current?.contains(document.activeElement));
        const popoverOpen =
          settingsOpenRef.current || Boolean(topBarRef.current?.querySelector('[aria-expanded="true"]'));
        if (!shouldHoldAutoRevealedBar({ pointerInside: false, focusInside, popoverOpen, forcePinned: false })) {
          clearTopBarHideTimer();
          setTopBarAutoOpen(false);
        }
      } else if (action === "show") {
        clearTopBarHideTimer();
        setTopBarAutoOpen(true);
      }
    },
    [clearTopBarHideTimer],
  );

  const handleChromeHideModeChange = useCallback(
    (mode: ChromeHideMode) => {
      clearSidebarHideTimer();
      clearTopBarHideTimer();
      setChromeHideMode(mode);
      mobileScrollHideRef.current = createMobileScrollHideState(0);
      if (mode === "auto") {
        setSidebarAutoOpen(false);
        // On widescreen keep topbar open until pointer leaves; on mobile hide immediately so auto-hide is clear.
        setTopBarAutoOpen(isWidescreenRef.current);
      } else {
        setSidebarAutoOpen(false);
        setTopBarAutoOpen(false);
      }
    },
    [clearSidebarHideTimer, clearTopBarHideTimer],
  );

  const resetSessionState = useCallback(() => {
    sessionEpoch.current += 1;
    healthRequest.current += 1;
    libraryRequest.current += 1;
    pageRequest.current += 1;
    pageAbort.current?.abort();
    pageAbort.current = null;
    freshLibraryRequest.current = null;
    freshLibraryLoad.current = null;
    setTreeState("idle");
    loadedLibrarySyncAt.current = undefined;
    loadedContentRevision.current = undefined;
    refreshAttemptRevision.current = undefined;
    skipNextInitialLoad.current = false;
    mediaAccessRefresh.current = null;
    latestMediaAccess.current = null;
    mediaAccessRefreshedAt.current = 0;
    folderDeletionPending.current = false;
    collectionPending.current = false;
    moving.current = false;
    restoreSidebarForDrag.current = false;
    clearSidebarHideTimer();
    clearTopBarHideTimer();
    firstPageCache.clear();
    clearItemDetailsCache();
    setAuthenticated(false);
    setBootstrapError("");
    setLibrary(null);
    setItems([]);
    setCursor(null);
    setHasMore(false);
    setLoading(false);
    setQuery("");
    setDebouncedQuery("");
    setSearchError(null);
    setFolder(null);
    setTrashView(false);
    setSelectedIndex(null);
    setSelectionMode(false);
    setSelectedIds(new Set());
    setContextMenu(null);
    setLibraryAction(null);
    setSidebarOpen(false);
    setSidebarAutoOpen(false);
    setTopBarAutoOpen(false);
    setSettingsOpen(false);
    setBrowsePanelOpen(false);
    setConfirmDialog(null);
    setToast(null);
    lastTrashJobJsonRef.current = "";
    setSimilarityRefreshToken(0);
    setLoadError("");
    setShapes([]);
    setCustomShapeWidth("");
    setCustomShapeHeight("");
    setColor("");
    setColorAccuracy(20);
    setAppliedColor("");
    setAppliedColorAccuracy(20);
    setShareDialog(null);
    setShareFilter(undefined);
    setToolSource(undefined);
    setSettingsModalOpen(false);
    setSetupCenter(null);
    setSetupWizardOpen(false);
    setTagManagerOpen(false);
    closeInspector();
    setFocusedItemId(null);
    setCompareAnchor(null);
    setCompareItems(null);
    tagRequest.current++;
    setAllTags(null);
    setMediaAccess(null);
    setDraggingFiles(false);
    setCollectingFiles(false);
    setInternalDrag(null);
    setClassifyIds(null);
    setMoveDialog(null);
    setMoveError(null);
    setIsMoving(false);
    restoredSearchKey.current = null;
  }, [clearSidebarHideTimer, clearTopBarHideTimer, closeInspector, setBrowsePanelOpen, setSidebarOpen, setToast]);

  useEffect(() => {
    if (!chrome.isAutoMode) {
      clearSidebarHideTimer();
      clearTopBarHideTimer();
      setSidebarAutoOpen(false);
      setTopBarAutoOpen(false);
    }
  }, [chrome.isAutoMode, clearSidebarHideTimer, clearTopBarHideTimer]);

  useEffect(() => {
    if ((selectedIndex !== null || sidebarOpen || browsePanelOpen) && chrome.isAutoMode) {
      clearSidebarHideTimer();
      clearTopBarHideTimer();
      setSidebarAutoOpen(false);
      setTopBarAutoOpen(false);
    }
  }, [browsePanelOpen, chrome.isAutoMode, clearSidebarHideTimer, clearTopBarHideTimer, selectedIndex, sidebarOpen]);

  useEffect(() => {
    if (!chrome.isAutoMode) return;
    if (internalDrag) {
      clearSidebarHideTimer();
      setSidebarAutoOpen(true);
    } else if (sidebarAutoOpen && !sidebarPointerInsideRef.current) {
      scheduleSidebarAutoHide();
    }
  }, [chrome.isAutoMode, clearSidebarHideTimer, internalDrag, scheduleSidebarAutoHide, sidebarAutoOpen]);

  useEffect(() => {
    if (!chrome.isAutoMode || settingsOpen || !topBarAutoOpen || topBarPointerInsideRef.current) return;
    scheduleTopBarAutoHide();
  }, [chrome.isAutoMode, scheduleTopBarAutoHide, settingsOpen, topBarAutoOpen]);

  useEffect(
    () => () => {
      clearSidebarHideTimer();
      clearTopBarHideTimer();
    },
    [clearSidebarHideTimer, clearTopBarHideTimer],
  );

  useEffect(() => {
    if (trashView && library && library.role !== "admin") setTrashView(false);
  }, [library, trashView]);

  useEffect(() => {
    setTrashView(false);
    setRemoval(null);setCreatorEdit(undefined);afterTrash.current=null;setTreeCommand(undefined);setContextMenu(null);
    setConfirmDialog(null);
  }, [library?.profileId]);

  const updateMediaAccess = useCallback((next: MediaAccess | null) => {
    setMediaAccess((current) => (
      current?.token === next?.token && current?.expiresAt === next?.expiresAt ? current : next
    ));
  }, []);

  const loadLibrary = useCallback(
    async (fresh = false, forceFresh = false): Promise<LibraryResponse | null> => {
      const epoch = sessionEpoch.current;
      if (fresh && freshLibraryLoad.current && !forceFresh) return freshLibraryLoad.current;
      if (forceFresh) {
        libraryRequest.current++;
        healthRequest.current++;
        freshLibraryLoad.current = null;
        freshLibraryRequest.current = null;
      }
      if (!fresh && freshLibraryRequest.current !== null) return null;
      const request = ++libraryRequest.current;
      if (fresh) {
        freshLibraryRequest.current = request;
        const pending = api<LibraryResponse>("/api/library?fresh=1&covers=defer", { cache: "no-store" })
          .then((response) => {
            if (epoch !== sessionEpoch.current || request !== libraryRequest.current) return null;
            loadedLibrarySyncAt.current = response.index.lastSyncAt;
            setTreeState("ready");
            libraryTreeLoaded.current = true;
            setBatchPreviousSupport(response.profileId, Boolean(response.capabilities?.batchUpdatePrevious));
            setLibrary(response);
            updateMediaAccess(response.mediaAccess);
            return response;
          })
          .catch((error: unknown) => {
            if (epoch === sessionEpoch.current && error instanceof ApiError && error.status === 401)
              resetSessionState();
            throw error;
          });
        freshLibraryLoad.current = pending;
        try {
          return await pending;
        } finally {
          if (freshLibraryRequest.current === request) freshLibraryRequest.current = null;
          if (freshLibraryLoad.current === pending) freshLibraryLoad.current = null;
        }
      }
      try {
        const response = await api<LibraryResponse>("/api/library?covers=defer");
        if (epoch !== sessionEpoch.current || request !== libraryRequest.current) return null;
        loadedLibrarySyncAt.current = response.index.lastSyncAt;
        setTreeState("ready");
        libraryTreeLoaded.current = true;
        setBatchPreviousSupport(response.profileId, Boolean(response.capabilities?.batchUpdatePrevious));
        setLibrary(response);
        updateMediaAccess(response.mediaAccess);
        return response;
      } catch (error: unknown) {
        if (epoch === sessionEpoch.current && error instanceof ApiError && error.status === 401) resetSessionState();
        throw error;
      }
    },
    [resetSessionState, updateMediaAccess],
  );

  const refreshStatus = useCallback(async () => {
    if (authenticatedRef.current !== true) return;
    const epoch = sessionEpoch.current;
    const request = ++healthRequest.current;
    try {
      const health = await api<HealthResponse>("/api/health");
      if (epoch !== sessionEpoch.current || request !== healthRequest.current) return;
      if (health.authenticated) {
        const currentLibrary = libraryRef.current;
        const currentScope = currentLibrary
          ? authScopeKey(currentLibrary.role, currentLibrary.access, currentLibrary.profileId)
          : null;
        const nextScope = authScopeKey(
          health.role,
          health.access,
          health.index.source.profileId ?? currentLibrary?.profileId,
        );
        if (currentScope !== null && currentScope !== nextScope) {
          resetSessionState();
          void loadBootstrapRef.current?.();
          return;
        }
        setAuthenticated(true);
        setLibrary((current) => {
          if (!current) return current;
          const nextContentRevision = health.contentRevision ?? current.contentRevision;
          const nextItemCount = health.itemCount ?? current.itemCount;
          const nextTrashCount = health.trashCount ?? current.trashCount;
          if (
            current.role === health.role &&
            current.contentRevision === nextContentRevision &&
            current.itemCount === nextItemCount &&
            current.trashCount === nextTrashCount &&
            JSON.stringify(current.access) === JSON.stringify(health.access) &&
            JSON.stringify(current.index) === JSON.stringify(health.index)
          ) {
            return current;
          }
          return {
            ...current,
            index: health.index,
            role: health.role,
            access: health.access,
            contentRevision: nextContentRevision,
            itemCount: nextItemCount,
            trashCount: nextTrashCount,
          };
        });
      } else {
        resetSessionState();
      }
    } catch {
      // A failed health check says nothing about whether this browser's session is valid.
    }
  }, [resetSessionState]);

  const loadBootstrap = useCallback(async () => {
    const epoch = sessionEpoch.current;
    healthRequest.current++;
    setBootstrapError("");
    setAuthenticated(null);
    try {
      const tier = detectClientMediaTier();
      const preBoot = readSavedSearchForBootstrap();
      const preSaved = preBoot?.state ?? null;
      const savedNormalized = normalizeSortAndOrder(preSaved?.sort, preSaved?.sortOrder);
      let lowZoom = false;
      if (tier !== "compact" && typeof localStorage !== "undefined") {
        try {
          const zoom = Number(localStorage.getItem("raven-gallery-zoom"));
          lowZoom = Number.isFinite(zoom) && zoom > 0 && zoom <= 70;
        } catch { /* ignore */ }
      }
      const pageLimit = tier === "compact" ? 24 : savedNormalized.sort === "random" ? 32 : lowZoom ? 120 : 60;
      const skipFolders = !isWidescreenRef.current || sidebarCollapsedRef.current;
      const bootstrapParams = buildBootstrapSearchParams(preSaved, {
        pageLimit,
        tier,
        skipFolders,
        shuffleSeed: shuffleSeedRef.current,
      });
      const response = await api<BootstrapResponse>(`/api/bootstrap?${bootstrapParams}`);
      if (epoch !== sessionEpoch.current) return;
      markStartup("bootstrap");
      loadedLibrarySyncAt.current = response.library.index.lastSyncAt;
      setTreeState(response.library.folders?.length ? "ready" : "idle");
      setBatchPreviousSupport(response.library.profileId, Boolean(response.library.capabilities?.batchUpdatePrevious));
      const actualKey = searchStorageKeyFor(response.library);
      persistLastSearchKey(actualKey);
      const hasActualSaved = (() => {
        try {
          return typeof localStorage !== "undefined" && Boolean(localStorage.getItem(actualKey));
        } catch {
          return false;
        }
      })();
      const bootMatchedSaved = preBoot ? preBoot.key === actualKey : !hasActualSaved;
      if (bootMatchedSaved) {
        restoredSearchKey.current = actualKey;
        skipNextInitialLoad.current = true;
        const appliedQuery = preSaved && typeof preSaved.query === "string" ? preSaved.query : "";
        const appliedFolder = preSaved && typeof preSaved.folder === "string" ? preSaved.folder : null;
        const appliedIncludeSubfolders = Boolean(preSaved && typeof preSaved.includeSubfolders === "boolean" ? preSaved.includeSubfolders : false);
        const appliedShapes = preSaved && Array.isArray(preSaved.shapes) ? preSaved.shapes : [];
        const appliedCustomW = preSaved && typeof preSaved.customShapeWidth === "string" ? preSaved.customShapeWidth : "";
        const appliedCustomH = preSaved && typeof preSaved.customShapeHeight === "string" ? preSaved.customShapeHeight : "";
        const appliedColorValue = preSaved && typeof preSaved.color === "string" ? preSaved.color : "";
        const appliedColorAcc = preSaved && typeof preSaved.colorAccuracy === "number" ? preSaved.colorAccuracy : 20;
        if (preSaved) {
          if (appliedQuery !== "") {
            setQuery(appliedQuery);
            setDebouncedQuery(appliedQuery.trim());
          }
          if (appliedFolder !== null) setFolder(appliedFolder);
          if (savedNormalized.sort !== "newest") setSort(savedNormalized.sort);
          if (savedNormalized.sortOrder !== defaultSortOrderFor("newest")) setSortOrder(savedNormalized.sortOrder);
          if (typeof preSaved.includeSubfolders === "boolean") setIncludeSubfolders(preSaved.includeSubfolders);
          if (appliedShapes.length > 0) setShapes(appliedShapes);
          if (appliedCustomW !== "") setCustomShapeWidth(appliedCustomW);
          if (appliedCustomH !== "") setCustomShapeHeight(appliedCustomH);
          if (appliedColorValue !== "") {
            setColor(appliedColorValue);
            setAppliedColor(appliedColorValue);
          }
          if (appliedColorAcc !== 20) {
            setColorAccuracy(appliedColorAcc);
            setAppliedColorAccuracy(appliedColorAcc);
          }
        }
        const cacheParams = galleryPageParams({
          creatorQuery: "",
          creatorMode: false,
          activeWork: null,
          sort: savedNormalized.sort,
          sortOrder: savedNormalized.sortOrder,
          shuffleSeed: shuffleSeedRef.current,
          folder: appliedFolder,
          includeSubfolders: appliedIncludeSubfolders,
          trashView: false,
          debouncedQuery: appliedQuery.trim(),
          shapes: appliedShapes,
          customShapeWidth: appliedCustomW,
          customShapeHeight: appliedCustomH,
          appliedColor: appliedColorValue,
          appliedColorAccuracy: appliedColorAcc,
          cursor: null,
        }, true);
        cacheFirstPage(cacheParams.toString(), response.page);
      } else {
        skipNextInitialLoad.current = false;
      }
      libraryTreeRequested.current = false;
      libraryTreeLoaded.current = !skipFolders || (response.library.folders?.length ?? 0) > 0;
      setLibrary(response.library);
      loadedContentRevision.current = response.library.contentRevision;
      setItems(response.page.items);
      setCursor(response.page.nextCursor);
      setHasMore(Boolean(response.page.nextCursor));
      updateMediaAccess(response.page.mediaAccess ?? response.library.mediaAccess);
      setBootstrapError("");
      setAuthenticated(true);
    } catch (error) {
      if (epoch !== sessionEpoch.current) return;
      if (error instanceof ApiError && error.status === 401) resetSessionState();
      else setBootstrapError(error instanceof Error ? error.message : "无法连接服务");
    }
  }, [resetSessionState, updateMediaAccess]);
  loadBootstrapRef.current = loadBootstrap;

  const refreshMediaAccess = useCallback((): Promise<MediaAccess | null> => {
    if (mediaAccessRefresh.current) return mediaAccessRefresh.current;
    const epoch = sessionEpoch.current;
    if (Date.now() - mediaAccessRefreshedAt.current < 5_000) return Promise.resolve(latestMediaAccess.current);
    const pending = api<{ mediaAccess: MediaAccess | null }>("/api/media/access", { cache: "no-store" })
      .then((response) => {
        if (epoch !== sessionEpoch.current) return null;
        latestMediaAccess.current = response.mediaAccess;
        mediaAccessRefreshedAt.current = Date.now();
        updateMediaAccess(response.mediaAccess);
        return response.mediaAccess;
      })
      .catch((error: unknown) => {
        if (epoch !== sessionEpoch.current) return null;
        if (error instanceof ApiError && error.status === 401) {
          resetSessionState();
          return null;
        }
        mediaAccessRefreshedAt.current = Date.now();
        return latestMediaAccess.current;
      });
    mediaAccessRefresh.current = pending;
    void pending.finally(() => {
      if (mediaAccessRefresh.current === pending) mediaAccessRefresh.current = null;
    });
    return pending;
  }, [resetSessionState, updateMediaAccess]);

  useEffect(() => {
    latestMediaAccess.current = mediaAccess;
  }, [mediaAccess]);

  useEffect(() => {
    canRefreshGallery.current = galleryAtTop && selectedIndex === null;
  }, [galleryAtTop, selectedIndex]);

  const indexSyncRunning = deriveIndexSyncActivity(library?.index ?? null)?.tone === "running";
  useEffect(() => {
    if (!authenticated || !indexSyncRunning) return;
    const timer = window.setInterval(() => {
      if (!document.hidden && navigator.onLine !== false) void refreshStatus();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [authenticated, indexSyncRunning, refreshStatus]);

  useEffect(() => {
    void loadBootstrap();
    const pollIntervalMs = detectClientMediaTier() === "compact" ? 30_000 : 10_000;
    let lastHealthCheckAt = Date.now();
    const runStatusCheck = (): void => {
      if (document.hidden || navigator.onLine === false) return;
      lastHealthCheckAt = Date.now();
      void refreshStatus();
    };
    const timer = window.setInterval(runStatusCheck, pollIntervalMs);
    const onVisibilityChange = (): void => {
      if (!document.hidden && navigator.onLine !== false && Date.now() - lastHealthCheckAt >= 5_000) {
        runStatusCheck();
      }
    };
    const onOnline = (): void => {
      if (!document.hidden) runStatusCheck();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
      pageAbort.current?.abort();
    };
  }, [loadBootstrap, refreshStatus]);

  useEffect(() => {
    if (!authenticated || !mediaAccess) return;
    const refreshBeforeExpiry = 60_000;
    const delay = Math.max(0, mediaAccess.expiresAt - Date.now() - refreshBeforeExpiry);
    let cancelled = false;
    const refresh = async () => {
      const result = await refreshMediaAccess();
      if (!cancelled && (!result || result.expiresAt <= mediaAccess.expiresAt)) {
        timer = window.setTimeout(refresh, 10_000);
      }
    };
    let timer = window.setTimeout(refresh, Math.min(delay, 2_147_000_000));
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [authenticated, mediaAccess, refreshMediaAccess]);

  useEffect(() => {
    if (authenticated && library) markStartup("gallery");
  }, [authenticated, library]);

  useEffect(() => {
    if (!authenticated || !library || loadedLibrarySyncAt.current === library.index.lastSyncAt) return;
    if (library.engine === "vault-v1" && treeState !== "ready") return;
    void loadLibrary(true).catch(() => undefined);
  }, [authenticated, library, loadLibrary, treeState]);

  useEffect(() => {
    if (treeState !== "waiting") return;
    const timer = window.setTimeout(() => setTreeState("retry"), 2000);
    return () => window.clearTimeout(timer);
  }, [treeState]);

  useEffect(() => {
    if (!authenticated || !library || (treeState !== "idle" && treeState !== "retry")) return;
    const visible = (isWidescreen && !chrome.sidebarHidden) || sidebarOpen || browsePanelOpen || internalDrag;
    if (!visible && !folder && !classifyIds && !moveDialog && !settingsModalOpen) return;
    const epoch = sessionEpoch.current;
    setTreeState("loading");
    void loadLibrary().then((result) => {
      if (!result && epoch === sessionEpoch.current) {
        setTreeState(state => state === "loading" ? (freshLibraryRequest.current !== null ? "waiting" : "failed") : state);
      }
    }).catch((error: unknown) => {
      if (epoch !== sessionEpoch.current) return;
      const transient = !(error instanceof ApiError) || error.status >= 500;
      setTreeState(state => state !== "loading" ? state :
        treeState === "idle" && transient ? "waiting" : "failed");
    });
  }, [
    treeState,
    authenticated,
    browsePanelOpen,
    chrome.sidebarHidden,
    folder,
    internalDrag,
    isWidescreen,
    library,
    loadLibrary,
    classifyIds,
    moveDialog,
    settingsModalOpen,
    sidebarOpen,
  ]);

  useEffect(() => {
    setDebouncedQuery(query.trim());
  }, [query]);

  useLayoutEffect(() => {
    if (!searchStorageKey || restoredSearchKey.current === searchStorageKey) return;
    restoredSearchKey.current = searchStorageKey;
    let saved: Partial<SavedSearchState> = {};
    try {
      saved = JSON.parse(localStorage.getItem(searchStorageKey) ?? "{}") ?? {};
    } catch { /* Use defaults for unreadable preferences. */ }
    const normalized = normalizeSortAndOrder(saved.sort, saved.sortOrder);
    const text = typeof saved.query === "string" ? saved.query : "";
    const folder = typeof saved.folder === "string" ? saved.folder : null;
    const shapes = Array.isArray(saved.shapes) ? saved.shapes : [];
    const color = typeof saved.color === "string" ? saved.color : "";
    if (text.trim() || folder || shapes.length || color || normalized.sort !== "newest" || normalized.sortOrder !== defaultSortOrderFor("newest")) {
      setItems([]);
      setHasMore(false);
    }
    setQuery(text);
    setDebouncedQuery(text.trim());
    setFolder(folder);
    setSort(normalized.sort);
    setSortOrder(normalized.sortOrder);
    setIncludeSubfolders(typeof saved.includeSubfolders === "boolean" ? saved.includeSubfolders : readBooleanFlag("raven-include-subfolders"));
    setShapes(shapes);
    setCustomShapeWidth(typeof saved.customShapeWidth === "string" ? saved.customShapeWidth : "");
    setCustomShapeHeight(typeof saved.customShapeHeight === "string" ? saved.customShapeHeight : "");
    setColor(color);
    setColorAccuracy(typeof saved.colorAccuracy === "number" ? saved.colorAccuracy : 20);
  }, [searchStorageKey]);

  useEffect(() => {
    if (!searchStorageKey || restoredSearchKey.current !== searchStorageKey) return;
    const state: SavedSearchState = {
      query,
      folder: folderSelection,
      sort,
      sortOrder,
      includeSubfolders,
      shapes,
      customShapeWidth,
      customShapeHeight,
      color,
      colorAccuracy,
    };
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(searchStorageKey, JSON.stringify(state));
        persistLastSearchKey(searchStorageKey);
      } catch { /* ignore */ }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [
    color,
    colorAccuracy,
    customShapeHeight,
    customShapeWidth,
    folderSelection,
    includeSubfolders,
    query,
    searchStorageKey,
    shapes,
    sort,
    sortOrder,
  ]);

  useEffect(() => {
    if (appPrefsMountedRef.current) writeBooleanFlag("raven-include-subfolders", includeSubfolders);
  }, [includeSubfolders]);

  useEffect(() => {
    if (!appPrefsMountedRef.current) return;
    try { localStorage.setItem("raven-view-mode", viewMode); } catch { /* Keep in-memory preference. */ }
  }, [viewMode]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setAppliedColor(color);
      setAppliedColorAccuracy(colorAccuracy);
    }, 160);
    return () => window.clearTimeout(timer);
  }, [color, colorAccuracy]);

  useGlobalShortcuts(
    Boolean(authenticated && library && !settingsModalOpen && !tagManagerOpen && !trashDialogOpen && !moveDialog),
    shortcutBindings,
    selectedIndex !== null,
    {
      "focus-folder-search": () => {
        setSelectedIndex(null);
        if (isAutoChromeRef.current) {
          clearSidebarHideTimer();
          setSidebarAutoOpen(true);
        } else setSidebarCollapsed(false);
        openSidebar();
        window.setTimeout(() => folderSearchInputRef.current?.focus(), 0);
      },
      "toggle-sidebar": () => {
        const toggle = isAutoChromeRef.current ? setSidebarAutoOpen : setSidebarCollapsed;
        toggle(value => !value);
      },
      "toggle-topbar": () => {
        const toggle = isAutoChromeRef.current ? setTopBarAutoOpen : setTopBarHidden;
        toggle(value => !value);
      },
      "open-settings": () => {
        setSelectedIndex(null);
        closeDrawers();
        setSettingsModalOpen(true);
      },
      "view-waterfall": () => setViewMode("waterfall"),
      "view-adaptive": () => setViewMode("adaptive"),
      "view-grid": () => setViewMode("grid"),
      "view-list": () => setViewMode("list"),
      "toggle-theme": toggleTheme,
    },
  );

  const loadPage = useCallback(
    async (reset: boolean, background = false, folderOverride?: string | null, reportFailure = false) => {
      if ((!reset && (loading || pageAbort.current || selectRequest.current)) || !authenticated) return;
      if (reset) selectRequest.current?.abort();
      const epoch = sessionEpoch.current;
      const request = ++pageRequest.current;
      pageAbort.current?.abort();
      const controller = new AbortController();
      pageAbort.current = controller;
      setLoading(true);
      setLoadError("");
      try {
        const params = galleryPageParams({
          creatorQuery, creatorMode, activeWork, sort, sortOrder, shuffleSeed, includeSubfolders, trashView,
          folder: folderOverride === undefined ? folder : folderOverride,
          debouncedQuery, shapes, customShapeWidth, customShapeHeight, appliedColor, appliedColorAccuracy, cursor,
        }, reset);
        const cacheKey = params.toString();
        if (reset && !background && sort !== "random") {
          const cached = firstPageCache.get(cacheKey);
          if (cached && cached.contentRevision === library?.contentRevision) {
            setSearchError(null);
            loadedContentRevision.current = cached.contentRevision;
            setInitialCover(cached.cover && { ...cached.cover, creatorId: params.get("creators") ?? "" });
            setItems(cached.items);
            setCursor(cached.nextCursor);
            setHasMore(Boolean(cached.nextCursor));
            return;
          }
        }
        const page = await api<ItemPage>(`/api/items?${params}`, {
          signal: controller.signal,
          headers: reset && !background && creatorMode && params.has("creators") ? { "x-raven-browse": "creator" } : undefined,
        });
        if (epoch !== sessionEpoch.current || pageRequest.current !== request) return;
        if (background && !canRefreshGallery.current) {
          refreshAttemptRevision.current = undefined;
          return;
        }
        setSearchError(null);
        if (reset) loadedContentRevision.current = page.contentRevision;
        setItems((current) => (reset ? page.items : [...current, ...page.items]));
        setCursor(page.nextCursor);
        setHasMore(Boolean(page.nextCursor));
        updateMediaAccess(page.mediaAccess);
        if (reset) cacheFirstPage(cacheKey, page);
      } catch (error) {
        if (epoch !== sessionEpoch.current || pageRequest.current !== request || controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) resetSessionState();
        else if (error instanceof ApiError && error.code === "INVALID_SEARCH_SYNTAX") {
          setSearchError({ message: error.message, start: error.start, end: error.end });
        } else setLoadError(error instanceof Error ? error.message : "无法载入图片");
        if (reportFailure) throw error;
      } finally {
        if (pageRequest.current === request) {
          pageAbort.current = null;
          setViewRefreshing(false);
          setLoading(false);
        }
      }
    },
    [
      activeWork,
      creatorQuery,
      creatorMode,
      appliedColor,
      appliedColorAccuracy,
      authenticated,
      cursor,
      customShapeHeight,
      customShapeWidth,
      debouncedQuery,
      folder,
      includeSubfolders,
      library?.contentRevision,
      loading,
      resetSessionState,
      shapes,
      shuffleSeed,
      sort,
      sortOrder,
      trashView,
      updateMediaAccess,
    ],
  );
  const loadPageRef = useRef(loadPage);
  loadPageRef.current = loadPage;

  const profileCreatorId = activeWork ? null : selectedCreatorId;
  useLayoutEffect(() => {
    // Clear stale tiles before paint. A cached page replaces them in the same commit cycle.
    setInitialCover(undefined);
    if (profileCreatorId) setItems([]);
  }, [profileCreatorId]);

  useLayoutEffect(() => {
    if (skipNextInitialLoad.current) {
      skipNextInitialLoad.current = false;
      return;
    }
    setCursor(null);
    setHasMore(true);
    setSelectedIndex(null);
    if (authenticated) void loadPage(true);
    // loadPage intentionally changes with cursor/loading; filters are the reset boundary.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    creatorQuery,
    creatorMode,
    appliedColor,
    appliedColorAccuracy,
    authenticated,
    customShapeHeight,
    customShapeWidth,
    debouncedQuery,
    folder,
    includeSubfolders,
    shapes,
    shuffleSeed,
    sort,
    sortOrder,
    trashView,
  ]);

  useEffect(() => {
    const revision = library?.contentRevision;
    if (
      !authenticated ||
      !galleryAtTop ||
      selectedIndex !== null ||
      loading ||
      pageAbort.current !== null ||
      folderDeletionPending.current ||
      revision === undefined
    )
      return;
    if (revision === loadedContentRevision.current || revision === refreshAttemptRevision.current) return;
    // Defer automatic replacement while browsing deeper pages or viewing an item.
    refreshAttemptRevision.current = revision;
    void loadPage(true, true);
  }, [authenticated, galleryAtTop, library?.contentRevision, loadPage, loading, selectedIndex]);

  const loadShapeCounts = useCallback(async (signal?: AbortSignal): Promise<ShapeCounts> => {
    const params = new URLSearchParams(activeWork ? "" : creatorQuery);
    if (debouncedQuery) params.set("q", debouncedQuery);
    if (trashView) params.set("trash", "true");
    else if (folder) params.set("folder", folder);
    if (!trashView && folder && includeSubfolders) params.set("includeSubfolders", "true");
    if (appliedColor) params.set("color", appliedColor);
    if (appliedColor.startsWith("#")) params.set("colorAccuracy", String(appliedColorAccuracy));
    const response = await api<ShapeCountsResponse>(`/api/items/shapes?${params}`, { signal });
    return response.counts;
  }, [
    activeWork,
    creatorQuery,
    appliedColor,
    appliedColorAccuracy,
    debouncedQuery,
    folder,
    includeSubfolders,
    trashView,
  ]);

  const toggleShape = useCallback((shape: ShapeFilterKey) => {
    setShapes((current) =>
      current.includes(shape) ? current.filter((value) => value !== shape) : [...current, shape],
    );
  }, []);

  useEffect(() => {
    if (!sidebarOpen && !browsePanelOpen) return;
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        closeDrawers();
        setContextMenu(null);
      }
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [browsePanelOpen, closeDrawers, sidebarOpen]);

  const selected = selectedIndex === null ? null : items[selectedIndex];
  const [pendingNext, setPendingNext] = useState<string | null>(null);
  useEffect(() => {
    if (!pendingNext) return;
    if (selectedIndex !== null && selected?.id === pendingNext) {
      if (selectedIndex + 1 < items.length) setSelectedIndex(selectedIndex + 1);
      else if (loading) return;
    }
    setPendingNext(null);
  }, [pendingNext, selectedIndex, selected?.id, items.length, loading]);
  const neighborPreloadRef = useRef<Map<string, HTMLImageElement>>(new Map());
  useEffect(() => {
    const cache = neighborPreloadRef.current;
    if (selectedIndex === null) {
      for (const image of cache.values()) {
        if (!image.complete) image.removeAttribute("src");
      }
      cache.clear();
      return;
    }
    const tier = detectClientMediaTier();
    const keepUrls = new Set<string>();
    for (const index of [selectedIndex - 1, selectedIndex, selectedIndex + 1]) {
      const neighbor = items[index];
      if (!neighbor || neighbor.previewCapability !== "native-image" || neighbor.ext.toLowerCase() === "gif") continue;
      const url = mediaUrl(neighbor.id, neighbor.modificationTime, "preview", mediaAccess, undefined, tier);
      keepUrls.add(url);
      if (index !== selectedIndex && !cache.has(url)) {
        const image = new Image();
        image.decoding = "async";
        image.src = url;
        cache.set(url, image);
      }
    }
    for (const [url, image] of cache) {
      if (!keepUrls.has(url)) {
        if (!image.complete) image.removeAttribute("src");
        cache.delete(url);
      }
    }
  }, [items, mediaAccess, selectedIndex]);

  const folderTree = library?.folders ?? EMPTY_FOLDERS;
  const folderTrail = useMemo(() => findFolderTrail(folderTree, folder), [folderTree, folder]);
  const selectedFolder = folderTrail.at(-1);
  const parentFolder = folderTrail.at(-2);
  const [showAllSubfolders, setShowAllSubfolders] = useState(false);
  const hasSubfolders = !trashView && Boolean(selectedFolder?.children?.length);
  const subfolderView = hasSubfolders && showAllSubfolders;
  useEffect(() => {
    setShowAllSubfolders(false);
  }, [folder, hasSubfolders, library?.profileId, debouncedQuery]);
  const moveSourceFolderId = useMemo(
    () => itemMoveSourceFolderId(folder, includeSubfolders, folderTree),
    [folder, folderTree, includeSubfolders],
  );
  const title = library?.name ?? "Raven";
  const indexMessage = library?.index.phase !== "ready" ? library?.index.message : null;
  const activeFilterCount = Number(Boolean(query.trim())) + Number(Boolean(color)) + shapes.length;
  const activeFilters: ActiveFilter[] = useMemo(() => [
    ...(query.trim() ? [{ kind: "query" as const, label: `搜索：${query.trim()}` }] : []),
    ...(color ? [{ kind: "color" as const, label: `颜色 ${color === "gray" ? "黑白" : color}` }] : []),
    ...shapes.map((shape): ActiveFilter => {
      const label =
        shape === "custom"
          ? `自定比例${customShapeWidth && customShapeHeight ? ` ${customShapeWidth}:${customShapeHeight}` : ""}`
          : (
              {
                landscape: "横图",
                portrait: "竖图",
                square: "方形",
                "panoramic-landscape": "细长横图",
                "panoramic-portrait": "细长竖图",
                "4:3": "4:3",
                "3:4": "3:4",
                "16:9": "16:9",
                "9:16": "9:16",
              } satisfies Record<Exclude<ShapeFilterKey, "custom">, string>
            )[shape];
      return { kind: "shape", shape, label };
    }),
  ], [color, customShapeHeight, customShapeWidth, query, shapes]);
  const clearFilters = useCallback((): void => {
    setQuery("");
    setSearchError(null);
    setColor("");
    setShapes([]);
    setCustomShapeWidth("");
    setCustomShapeHeight("");
  }, []);
  const removeFilter = useCallback((filter: ActiveFilter): void => {
    switch (filter.kind) {
      case "query":
        setQuery("");
        setSearchError(null);
        break;
      case "color":
        setColor("");
        break;
      case "shape":
        setShapes((current) => current.filter((shape) => shape !== filter.shape));
        if (filter.shape === "custom") {
          setCustomShapeWidth("");
          setCustomShapeHeight("");
        }
        break;
    }
  }, []);
  const sourceState = library?.index.source.state;
  const needsLibrary = sourceState === "unconfigured" || sourceState === "degraded";
  const parentFolderId = parentFolder?.id ?? null;
  const libraryRole = library?.role;
  const emptyStateAction: GalleryEmptyStateAction = useMemo(() => (
    needsLibrary
      ? {
          kind: "library",
          title: sourceState === "unconfigured" ? "还没有连接素材库" : "素材库暂时不可用",
          message: libraryRole !== "admin" ? "请联系管理员检查素材库。"
            : sourceState === "unconfigured" ? "创建 Vault 管理新素材，或打开已有的 Eagle 库。"
            : "检查磁盘连接和库路径，在索引管理中重新关联。",
          label: "打开索引管理",
          onActivate: libraryRole === "admin" ? () => setSettingsModalOpen(true) : undefined,
        }
      : activeFilterCount > 0
      ? { kind: "clear-filters", label: "清除筛选条件", onActivate: clearFilters }
      : trashView
        ? { kind: "parent-folder", label: "返回所有素材", onActivate: () => setTrashView(false) }
        : folder !== null
          ? { kind: "parent-folder", label: "返回上级文件夹", onActivate: () => setFolder(parentFolderId) }
          : null
  ), [activeFilterCount, clearFilters, folder, libraryRole, needsLibrary, parentFolderId, sourceState, trashView]);
  const unreadView = creatorMode && !activeWork && !trashView &&
    (creatorSelection.kind === "unread" || (creatorSelection.kind === "people" && creatorSelection.filter === "unread"));
  const galleryScrollResetKey = useMemo(
    () =>
      JSON.stringify({
        creatorQuery,
        appliedColor,
        appliedColorAccuracy,
        customShapeHeight,
        customShapeWidth,
        debouncedQuery,
        folder,
        includeSubfolders,
        shapes,
        shuffleSeed,
        sort,
        sortOrder,
        trashView,
      }),
    [
      creatorQuery,
      appliedColor,
      appliedColorAccuracy,
      customShapeHeight,
      customShapeWidth,
      debouncedQuery,
      folder,
      includeSubfolders,
      shapes,
      shuffleSeed,
      sort,
      sortOrder,
      trashView,
    ],
  );

  const beginInternalDrag = useCallback(
    (drag: InternalDrag, dataTransfer: DataTransfer): boolean => {
      if (moving.current) return false;
      if (drag.kind === "item" && drag.itemIds.length > 500) {
        notify("error", "error", "每次最多移动 500 项，请分批选择");
        return false;
      }
      writeInternalDrag(dataTransfer, drag);
      internalDragRef.current = drag;
      setInternalDrag(drag);
      setDraggingFiles(false);
      if (sidebarCollapsedRef.current) {
        restoreSidebarForDrag.current = true;
        setSidebarCollapsed(false);
      }
      return true;
    },
    [notify],
  );

  const endInternalDrag = useCallback(() => {
    internalDragRef.current = null;
    setInternalDrag(null);
    if (restoreSidebarForDrag.current) {
      restoreSidebarForDrag.current = false;
      setSidebarCollapsed(true);
    }
  }, []);

  useEffect(() => {
    if (!internalDrag) return;
    const cancel = (): void => endInternalDrag();
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") endInternalDrag();
    };
    window.addEventListener("dragend", cancel);
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("dragend", cancel);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", onKey);
    };
  }, [endInternalDrag, internalDrag]);

  useEffect(() => {
    endInternalDrag();
    setMoveDialog(null);
    setMoveError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [library?.profileId, library?.role]);

  const moveForbiddenIds = useMemo<ReadonlySet<string>>(
    () =>
      internalDrag?.kind === "folder"
        ? folderDescendantIds(folderTree, internalDrag.folderId)
        : EMPTY_ID_SET,
    [folderTree, internalDrag],
  );
  const canMoveToRoot = (drag: InternalDrag): boolean => planMove(drag, null, folderTree).kind === "ok";

  const performMove = async (operation: MoveOperation): Promise<void> => {
    if (moving.current || !library?.profileId || library.role !== "admin") return;
    moving.current = true;
    setIsMoving(true);
    setMoveError(null);
    let written = false;
    try {
      const result: { indexed: boolean; moved?: number; changedIds?: string[] } =
        operation.kind === "item"
          ? await moveItemsToFolder(
              operation.itemIds,
              operation.sourceFolderId,
              operation.targetFolderId,
              library.profileId,
            )
          : await moveFolderToParent(operation.folderId, operation.targetParentId, library.profileId);
      written = true;
      setMoveDialog(null);
      if ("moved" in result && result.moved === 0) {
        notify("move", "success", "素材已在目标文件夹");
        return;
      }
      if (operation.kind === "item") {
        const movedIds = new Set(operation.itemIds);
        // Adding a membership never invalidates another. Only a move out of a
        // folder can make an old inverse remove a later, deliberate re-addition.
        if (operation.sourceFolderId !== null) {
          const changed = new Set(result.changedIds ?? operation.itemIds);
          history.current = history.current
            .map((entry) => ({
              ...entry,
              changes: entry.changes.filter((change) => change.kind !== "folders" || !changed.has(change.id)),
            }))
            .filter((entry) => entry.changes.length);
          setUndoCount(history.current.length);
        }
        setSelectedIds((current) => new Set([...current].filter((id) => !movedIds.has(id))));
      }
      firstPageCache.clear();
      if (!result.indexed) throw new Error("索引尚未同步，请稍后刷新");
      const refreshed = await loadLibrary(true, true);
      if (!refreshed) throw new Error("素材库文件夹快照尚未更新，请刷新页面");
      if (refreshed.profileId !== library.profileId) return;
      await loadPageRef.current(true, false, folderRef.current, true);
      let message = "已移动文件夹";
      if (operation.kind === "item" && "moved" in result) {
        message =
          operation.sourceFolderId === null
            ? `已添加 ${result.moved} 个文件到目标文件夹，原文件夹保留`
            : `已移动 ${result.moved} 个文件`;
      }
      notify("move", "success", message);
    } catch (error) {
      const message = error instanceof Error ? error.message : "请刷新页面";
      if (written) notify("error", "error", `移动已完成，刷新失败：${message}`);
      else if (moveDialog) setMoveError(message);
      else notify("error", "error", message);
    } finally {
      moving.current = false;
      setIsMoving(false);
    }
  };

  const handleMoveDropRef = useRef<(targetFolderId: string | null, dataTransfer: DataTransfer) => void>(() => {});
  const handleMoveDropStable = useCallback((targetFolderId: string | null, dataTransfer: DataTransfer) => {
    handleMoveDropRef.current(targetFolderId, dataTransfer);
  }, []);
  const handleMoveDrop = (targetFolderId: string | null, dataTransfer: DataTransfer): void => {
    const activeDrag = internalDragRef.current;
    const drag = readInternalDrag(dataTransfer);
    endInternalDrag();
    if (!activeDrag || !drag || JSON.stringify(activeDrag) !== JSON.stringify(drag) || library?.role !== "admin")
      return;
    const plan = planMove(drag, targetFolderId, folderTree);
    if (plan.kind === "noop") return;
    if (plan.kind === "invalid") {
      notify("error", "error", plan.reason);
      return;
    }
    void performMove(plan.operation);
  };
  handleMoveDropRef.current = handleMoveDrop;

  const openItemMoveDialog = (id: string): void => {
    const itemIds = resolveItemDragIds(id, selectionMode, selectedIds);
    setContextMenu(null);
    if (moving.current) return;
    if (itemIds.length > 500) {
      notify("error", "error", "每次最多移动 500 项，请分批选择");
      return;
    }
    const drag: InternalDrag = {
      kind: "item",
      itemIds,
      // When browsing a folder with "include subfolders" on, the visible items may
      // belong to child folders, so there is no single trustworthy source membership.
      // Treat that like the "all images" view: add the target, keep existing folders.
      sourceFolderId: moveSourceFolderId,
    };
    setMoveError(null);
    setMoveDialog(drag);
  };

  const openFolderMoveDialog = (id: string): void => {
    setContextMenu(null);
    if (moving.current) return;
    setMoveError(null);
    setMoveDialog({ kind: "folder", folderId: id });
  };

  const confirmMoveTarget = (targetFolderId: string | null): void => {
    const drag = moveDialog;
    if (!drag) return;
    const plan = planMove(drag, targetFolderId, library?.folders ?? []);
    if (plan.kind !== "ok") {
      setMoveError(plan.reason);
      return;
    }
    void performMove(plan.operation);
  };

  const sidebarClass = [
    "sidebar",
    sidebarOpen || internalDrag ? "is-open" : "",
    chrome.isAutoMode
      ? sidebarAutoOpen
        ? "is-auto-open"
        : "is-auto-hidden"
      : chrome.sidebarHidden
        ? "is-collapsed"
        : "",
  ]
    .filter(Boolean)
    .join(" ");

  const handleRenameFolder = useCallback(
    async (folderId: string, nextName: string): Promise<void> => {
      if (!library?.profileId || library.role !== "admin") return;
      try {
        const result = await renameFolder(folderId, nextName, library.profileId);
        firstPageCache.clear();
        if (!result.indexed) throw new Error("索引尚未同步，请稍后刷新");
        const refreshed = await loadLibrary(true, true);
        if (!refreshed) throw new Error("素材库文件夹快照尚未更新，请刷新页面");
        notify("rename", "success", `已重命名为“${nextName}”`);
      } catch (error) {
        notify("error", "error", error instanceof Error ? error.message : "重命名文件夹失败");
      }
    },
    [library?.profileId, library?.role, loadLibrary, notify],
  );

  const refreshTagsSummary = useCallback(() => {
    const request = ++tagRequest.current;
    tagsLoadingRef.current = true;
    void fetchTagsOverview()
      .then((overview) => {
        if (request === tagRequest.current) {
          tagsLoadingRef.current = false;
          setAllTags(overview.tags);
        }
      })
      .catch(() => {
        if (request === tagRequest.current) {
          tagsLoadingRef.current = false;
          setAllTags(null);
        }
      });
  }, []);

  useEffect(() => {
    tagRequest.current++;
    tagsLoadingRef.current = false;
    setAllTags(null);
  }, [library?.profileId]);

  const ensureTags = () => {
    if (allTagsRef.current === null && !tagsLoadingRef.current) {
      setAllTags([]);
      refreshTagsSummary();
    }
  };

  const itemsById = useMemo(() => {
    const map = new Map<string, GalleryItem>();
    for (const item of items) map.set(item.id, item);
    return map;
  }, [items]);

  const appendTagQuery = (tag: string) => {
    const term = `标签:"${tag.replaceAll('"', '""')}"`;
    setQuery(current => current.trim() ? `${current.trim()} ${term}` : term);
    setSearchError(null);
  };

  useEffect(() => {
    closeInspector();
    focusedItemIdRef.current = null;
    setFocusedItemId(null);
  }, [closeInspector, library?.profileId, library?.role]);

  const handleAnnotationCountChange = useCallback((itemId: string, count: number): void => {
    setItems((current) =>
      current.map((item) => (item.id === itemId ? { ...item, annotationCount: count } : item)),
    );
    firstPageCache.clear();
  }, []);

  const handleSortFieldChange = useCallback((value: GallerySort) => {
    if (value === "random") {
      setShuffleSeed(randomSeed());
    } else if (value === "oldest") {
      setSort("newest");
      setSortOrder("asc");
      return;
    } else {
      setSortOrder(defaultSortOrderFor(value));
    }
    setSort(value);
  }, []);

  const sidebarVisible = isWidescreen ? !chrome.sidebarHidden : sidebarOpen;
  const handleToggleSidebar = useCallback(() => {
    if (!isWidescreenRef.current) {
      setSidebarOpen((value) => !value);
    } else if (isAutoChromeRef.current) {
      setSidebarAutoOpen((value) => !value);
    } else {
      setSidebarCollapsed((value) => !value);
    }
  }, [setSidebarOpen]);

  const handleToggleInspector = useCallback(() => {
    if (inspectorOpen) setInspectorIds(null);
    else setFocusedItemId(focusedItemIdRef.current);
    setInspectorOpen(!inspectorOpen);
  }, [inspectorOpen]);

  const handleResetView = useCallback(() => {
    setViewMode("waterfall");
    setSort("newest");
    setSortOrder("desc");
    setIncludeSubfolders(false);
    setGalleryDisplay({ ...DEFAULT_GALLERY_DISPLAY_PREFERENCES });
    setSidebarCollapsed(false);
    setSidebarAutoOpen(false);
    setInspectorOpen(false);
    setInspectorIds(null);
  }, []);

  const handleRefreshView = useCallback(() => {
    if (viewRefreshing) return;
    setViewRefreshing(true);
    firstPageCache.clear();
    clearItemDetailsCache();
    if (sort === "random") {
      setShuffleSeed(randomSeed());
      if (creatorMode) creators.refresh();
      void loadLibrary(true, true).catch(() => undefined);
      return;
    }
    if (creatorMode) creators.refresh();
    void Promise.all([
      loadLibrary(true, true).catch(() => undefined),
      loadPageRef.current(true),
    ]).finally(() => setViewRefreshing(false));
  }, [creatorMode, creators, loadLibrary, sort, viewRefreshing]);

  const effectiveInspectorIds = useMemo(() => {
    if (!inspectorOpen) return [];
    if (inspectorIds && inspectorIds.length > 0) return inspectorIds;
    if (selectedIds.size > 0) return [...selectedIds];
    if (focusedItemId && itemsById.has(focusedItemId)) return [focusedItemId];
    if (items.length > 0) return [items[0].id];
    return [];
  }, [focusedItemId, inspectorIds, inspectorOpen, items, itemsById, selectedIds]);

  const handleSingleItemUpdated = useCallback(
    (updated: ItemDetails, meta?: { tagsChanged?: boolean }): void => {
      itemsEditRevRef.current += 1;
      itemDetailsCache.set(updated.id, updated);
      setItems((current) =>
        current.map((item) =>
          item.id === updated.id
            ? { ...item, favorite:updated.tags.includes("收藏"),star: updated.star, rating: updated.rating, modificationTime: updated.modificationTime }
            : item,
        ),
      );
      firstPageCache.clear();
      if ((meta?.tagsChanged ?? true) && allTagsRef.current !== null) refreshTagsSummary();
    },
    [refreshTagsSummary],
  );

  const handleBatchItemsUpdated = useCallback(
    (updatedList: BatchMetadataUpdateItem[], meta?: { tagsChanged?: boolean }): void => {
      itemsEditRevRef.current += 1;
      const byId = new Map(updatedList.map((entry) => [entry.id, entry]));
      setItems((current) =>
        current.map((item) => {
          const next = byId.get(item.id);
          return next
            ? { ...item, favorite:next.tags.includes("收藏"),star: next.star, rating: next.rating, modificationTime: next.modificationTime }
            : item;
        }),
      );
      firstPageCache.clear();
      patchItemDetailsCache(updatedList);
      if ((meta?.tagsChanged ?? true) && allTagsRef.current !== null) refreshTagsSummary();
    },
    [refreshTagsSummary],
  );

  const openClassify = useCallback((ids: string[]) => {
    if (!ids.length || moving.current) return;
    setMoveError(null);
    setContextMenu(null);
    setClassifyIds(ids);
  }, []);

  const [editing, setEditing] = useState(false);
  const {
    history, undoCount, setUndoCount, lastTargets, setLastTargets,
    decisions, screening, setScreening, record, mark, clearDecisions, rejectedCount,
  } = useScreening(library, libraryRef, selected?.id, galleryScrollResetKey, creatorMode);

  function finishScreening() {
    const rejected = items.filter((item) => decisions.get(item.id) === "reject").map((item) => item.id);
    setScreening(false);
    if (rejected.length) {
      setSelectedIndex(null);
      setSelectionMode(true);
      setSelectedIds(new Set(rejected));
      notify("move", "success", `已选中 ${rejected.length} 张待淘汰素材供复核，未删除文件`);
    } else notify("move", "success", "筛图结束，没有待淘汰素材");
    clearDecisions();
  }

  function refreshMemberships(ids: string[]) {
    firstPageCache.clear();
    clearItemDetailsCache(ids);
    setFolderRevision((value) => value + 1);
    void loadLibrary(true, true).catch(() => notify("error", "error", "分类已保存，请刷新文件夹列表"));
  }

  async function undo() {
    const entry = history.current.at(-1);
    if (!entry || !library || library.role !== "admin" || moving.current || editing || ratingBusy.current) return;
    const epoch = sessionEpoch.current;
    const active = () => sessionEpoch.current === epoch && libraryRef.current?.profileId === library.profileId;
    const restored: BatchMetadataUpdateItem[] = [];
    const folderIds = entry.changes.filter((c) => c.kind === "folders").map((c) => c.id);
    const hadTagChanges = entry.changes.some((c) => c.kind === "tags");
    moving.current = true;
    setIsMoving(true);
    try {
      const skipped = await restoreChanges(entry, library.profileId, active, mark, (item) => restored.push(item));
      if (!active()) return;
      history.current = history.current.filter((item) => item !== entry);
      setUndoCount(history.current.length);
      if (selectedIndex !== null && entry.focus) {
        const index = items.findIndex((item) => item.id === entry.focus);
        if (index >= 0) setSelectedIndex(index);
      }
      if (inspectorIds) closeInspector();
      if (skipped) notify("error", "error", `已跳过 ${skipped} 项后续修改，未覆盖新内容`);
      else notify("move", "success", "已撤销上一步");
    } catch (error) {
      if (active()) notify("error", "error", error instanceof Error ? error.message : "撤销失败");
    } finally {
      moving.current = false;
      setIsMoving(false);
      if (active()) {
        if (folderIds.length) refreshMemberships(folderIds);
        if (restored.length) {
          handleBatchItemsUpdated(restored, { tagsChanged: hadTagChanges });
          setFolderRevision((value) => value + 1);
        }
      }
    }
  }

  async function classify(targets: string[], ids = classifyIds): Promise<string[]> {
    if (!ids || !library || library.role !== "admin" || moving.current || editing || !targets.length) return [];
    const done: string[] = [];
    const epoch = sessionEpoch.current;
    moving.current = true;
    setIsMoving(true);
    setMoveError(null);
    try {
      const before = library.engine === "vault-v1" ? null : await snapshots(ids);
      if (epoch !== sessionEpoch.current) return [];
      const committed = new Map<string, Set<string>>();
      if (before && ids.some((id) => !Array.isArray(before.get(id)?.folderIds)))
        throw new Error("无法确认原有分类，请刷新后重试");
      try {
        for (const target of targets) {
          if (epoch !== sessionEpoch.current) break;
          const result = await moveItemsToFolder(ids, null, target, library.profileId);
          if (result.changedIds) committed.set(target, new Set(result.changedIds));
          done.push(target);
          if (!result.indexed) throw new Error("分类已写入，索引尚未同步，请稍后刷新");
        }
      } finally {
        if (done.length && epoch === sessionEpoch.current) {
          record(
            ids.flatMap((id) => {
              const added = done.filter(
                (target) => committed.get(target)?.has(id) ?? (before ? !before.get(id)!.folderIds.includes(target) : false),
              );
              return added.length ? [{ kind: "folders" as const, id, added }] : [];
            }),
          );
          setLastTargets(done);
          refreshMemberships(ids);
        }
      }
      if (epoch === sessionEpoch.current) {
        setClassifyIds(null);
        notify("move", "success", `已归入 ${done.length} 个文件夹，保留原分类`);
      }
    } catch (error) {
      if (epoch === sessionEpoch.current) {
        const reason = error instanceof Error ? error.message : "添加失败";
        const message = `已完成 ${done.length}/${targets.length} 个目录。${reason}`;
        if (classifyIds) setMoveError(message);
        else notify("error", "error", message);
      }
    } finally {
      moving.current = false;
      setIsMoving(false);
    }
    return done;
  }

  const repeatNames = useMemo(
    () =>
      lastTargets.flatMap((id) => {
        const target = findFolder(library?.folders ?? [], id);
        return target ? [target.name] : [];
      }),
    [lastTargets, library?.folders],
  );

  function repeat(ids: string[]) {
    if (!lastTargets.length || repeatNames.length !== lastTargets.length) {
      notify("error", "error", "请先按 F 选择有效的分类目录");
      return;
    }
    void classify(lastTargets, ids);
  }

  const handleTagsLoaded = useCallback((overview: TagsOverviewResponse): void => {
    tagRequest.current++;
    setAllTags(overview.tags);
  }, []);

  const handleTagsOverviewMutated = useCallback((overview: TagsOverviewResponse): void => {
    tagRequest.current++;
    setAllTags(overview.tags);
    firstPageCache.clear();
    clearItemDetailsCache();
  }, []);

  const folderSearchHint = useMemo(() => {
    const binding = shortcutBindings.find((item) => item.command === "focus-folder-search" && item.keys.length > 0);
    return binding ? binding.keys.map((token) => (token === "Shift" ? "⇧" : formatKeyLabel(token))).join("") : "";
  }, [shortcutBindings]);

  const [workBusy, setWorkBusy] = useState(false);
  const changeWork = async (action: "createWork" | "splitWork") => {
    if (!library || workBusy) return;
    const profileId = library.profileId;
    setWorkBusy(true);
    try {
      await api("/api/admin/creators", {
        method: "POST",
        headers: { "x-raven-admin": "1" },
        body: JSON.stringify({ profileId, action, id: activeWork, assetUids: [...selectedIds] }),
      });
      if (libraryRef.current?.profileId !== profileId) return;
      firstPageCache.clear();
      setGroupWorks(true);
      setOpenWork(null);
      setSelectedIds(new Set());
      setSelectionMode(false);
      await loadLibrary(true, true);
      if (libraryRef.current?.profileId === profileId) await loadPageRef.current(true);
    } catch (error) {
      notify("error", "error", error instanceof Error ? error.message : "作品操作失败");
    } finally {
      setWorkBusy(false);
    }
  };

  function refreshCreators() {
    if (!library || libraryRef.current?.profileId !== library.profileId) return;
    creators.refresh();
    firstPageCache.clear();
    return loadLibrary(true, true)
      .then(() => loadPageRef.current(true))
      .catch((error) => setLoadError(String(error)));
  }

  const sidebarResize = isWidescreen && (
    <SidebarResize
      sidebar={sidebarRef}
      collapsed={chrome.sidebarHidden}
      onCollapseChange={chrome.isAutoMode ? (hidden) => setSidebarAutoOpen(!hidden) : setSidebarCollapsed}
    />
  );

  const [treeCommand, setTreeCommand] = useState<ReturnType<typeof folderCommand>>();
  const [styleRevision, setStyleRevision] = useState(0);
  const styleKey = "folder-style:" + library?.profileId + ":";
  const consumeTreeRename = useCallback(() => setTreeCommand(undefined), []);
  const contextFolderTarget = contextMenu?.kind === "folder" ? contextMenu.id : undefined;
  const folderStyleValue = useMemo(
    () => ({
      key: styleKey,
      revision: styleRevision,
    }),
    [styleKey, styleRevision],
  );
  const folderContextValue = useMemo(
    () => ({
      command: treeCommand,
      consumeRename: consumeTreeRename,
      target: contextFolderTarget,
    }),
    [consumeTreeRename, contextFolderTarget, treeCommand],
  );
  const handleCreatorContext = useCallback((id: string, x: number, y: number) => {
    setContextMenu({ kind: "creator", id, x, y });
  }, []);
  const handleCreatorAdd = useCallback(() => {
    setCenterSection("import");
    setCenter("discovery");
  }, []);
  const preloadCreator = useCallback((id: string, signal: AbortSignal) => {
    if (!window.ravenDesktop || !creatorMode || !library || sort === "random" || trashView ||
        debouncedQuery || shapes.length || appliedColor || pageAbort.current) return;
    const params = galleryPageParams({
      creatorQuery: creatorParams({ kind: "people", ids: [id] }) + (groupWorks ? "&grouped=1" : ""),
      creatorMode, activeWork: null, sort, sortOrder, shuffleSeed, includeSubfolders, trashView, folder: null,
      debouncedQuery, shapes, customShapeWidth, customShapeHeight, appliedColor, appliedColorAccuracy, cursor: null,
    }, true);
    const key = params.toString();
    const epoch = sessionEpoch.current;
    const cached = firstPageCache.get(key);
    if (cached && cached.contentRevision === library.contentRevision) return;
    let cover: Pick<CreatorDetail, "banner" | "bannerPosition"> | undefined;
    void api<ItemPage>(`/api/items?${params}`, { signal }).then(page => {
      if (signal.aborted || epoch !== sessionEpoch.current) return;
      cacheFirstPage(key, { ...page, cover });
      for (const item of page.items.slice(0, 12)) {
        if (item.previewCapability !== "native-image") continue;
        const img = new Image();
        img.fetchPriority = "low";
        img.src = mediaUrl(item.id, item.modificationTime, "thumbnail", page.mediaAccess, undefined, "standard", null, false);
      }
    }).catch(() => { /* The foreground request handles errors. */ });
    const query = new URLSearchParams({ profileId: library.profileId, creatorId: id });
    void api<CreatorDetail>("/api/admin/creators?" + query, { signal }).then(({ banner, bannerPosition }) => {
      if (!banner || signal.aborted || epoch !== sessionEpoch.current) return;
      cover = { banner, bannerPosition };
      const page = firstPageCache.get(key);
      if (page) page.cover = cover;
      const img = new Image();
      img.fetchPriority = "low";
      img.src = mediaUrl(banner.id, banner.modificationTime, "thumbnail", latestMediaAccess.current, undefined, "standard", null, false);
    }).catch(() => { /* A missing cover does not block navigation. */ });
  }, [creatorMode, library, sort, sortOrder, groupWorks, trashView, debouncedQuery, shapes, appliedColor,
    shuffleSeed, includeSubfolders, customShapeWidth, customShapeHeight, appliedColorAccuracy]);

  const handleCreatorSelect = useCallback((value: CreatorSelection) => {
    setOpenWork(null);
    setCreatorSelection(value);
  }, []);
  const handleCreatorGroupContext = useCallback((group: { id: string; name: string }, x: number, y: number) => {
    setContextMenu({ kind: "creator-group", id: group.id, name: group.name, x, y });
  }, []);
  const handleCreatorChanged = useCallback(() => {
    galleryActionRefs.current.refreshCreators();
  }, []);
  const handleSettingsLibraryChanged = useCallback(async () => {
    clearItemDetailsCache();
    firstPageCache.clear();
    setFolder(null);
    await loadLibrary(true, true);
    await loadPageRef.current(true, false, null);
  }, [loadLibrary]);
  const handleSelectFolderFromTree = useCallback((id: string | null) => {
    setTrashView(false);
    setFolder(id);
    setSidebarOpen(false);
  }, [setSidebarOpen]);
  const handleFolderBlankMenu = useCallback((x: number, y: number) => {
    setContextMenu({ kind: "root", x, y });
  }, []);
  const handleContextFolder = useCallback((entry: Folder, x: number, y: number, expanded = false) => {
    setContextMenu({ kind: "folder", id: entry.id, name: entry.name, expanded, x, y });
  }, []);
  const handleOpenTagManager = useCallback(() => {
    setSelectedIndex(null);
    closeDrawers();
    setTagManagerOpen(true);
  }, [closeDrawers]);
  function returnToTasks() {
    setToolSource(undefined);
    setSettingsInitialSection(null);
    setSettingsModalOpen(false);
    setCenter("tasks");
  }

  const handleOpenSettings = useCallback(() => {
    setSelectedIndex(null);
    closeDrawers();
    setSettingsModalOpen(true);
  }, [closeDrawers]);
  const draftRef = useRef<CollectionDraft | null>(null);
  const handleSelectTrash = useCallback(() => {
    if (draftRef.current) {
      notify("error", "error", "请先保存或关闭当前收藏");
      return;
    }
    setTrashView(true);
    setFolder(null);
    setSidebarOpen(false);
  }, [notify, setSidebarOpen]);
  const rootAllowDrop = internalDrag !== null && canMoveToRoot(internalDrag);
  const sidebar = (
    <aside
      ref={sidebarRef}
      className={sidebarClass}
      onPointerEnter={() => {
        sidebarPointerInsideRef.current = true;
        if (chrome.isAutoMode) {
          clearSidebarHideTimer();
          setSidebarAutoOpen(true);
        }
      }}
      onPointerLeave={() => {
        sidebarPointerInsideRef.current = false;
        if (chrome.isAutoMode) scheduleSidebarAutoHide();
      }}
      onFocusCapture={() => {
        if (chrome.isAutoMode) clearSidebarHideTimer();
      }}
      onBlurCapture={(event: ReactFocusEvent<HTMLElement>) => {
        if (!chrome.isAutoMode) return;
        const nextFocused = event.relatedTarget as Node | null;
        if (!nextFocused || !sidebarRef.current?.contains(nextFocused)) {
          scheduleSidebarAutoHide();
        }
      }}
    >
      {chrome.isAutoMode && sidebarResize}
      <button type="button" className="sidebar-close" onClick={() => setSidebarOpen(false)} aria-label="关闭文件夹">
        <X size={18} />
      </button>
      {canBrowseCreators && (
        <div ref={creatorSwitchRef} className="view-mode-segmented creator-switch" role="group" aria-label="图库导航">
          <button
            type="button"
            className={!creatorMode ? "is-active" : ""}
            aria-pressed={!creatorMode}
            onClick={() => {
              setCreatorProfile(null);
              setOpenWork(null);
            }}
          >
            <FolderIcon size={14} />
            文件夹
          </button>
          <button
            type="button"
            className={creatorMode ? "is-active" : ""}
            aria-pressed={creatorMode}
            onPointerEnter={() => { preloadCreatorProfile(); creators.prefetch(); }}
            onFocus={creators.prefetch}
            onClick={() => {
              setTrashView(false);
              setCreatorProfile(library.profileId);
            }}
          >
            <UserRound size={14} />
            创作者
          </button>
        </div>
      )}
      {creatorMode ? (
        <CreatorTree
          key={library.profileId}
          profileId={library.profileId}
          mediaAccess={mediaAccess}
          directory={creators.directory}
          target={contextMenu?.kind==="creator"||contextMenu?.kind==="creator-group"?contextMenu.id:undefined}
          onContextCreator={handleCreatorContext}
          directoryError={creators.error}
          onAvatars={creators.updateAvatars}
          onAvatarNotice={setToast}
          onAdd={handleCreatorAdd}
          selection={creatorSelection}
          onSelect={handleCreatorSelect}
          preload={preloadCreator}
          onTitle={setCreatorTitle}
          searchRef={folderSearchInputRef}
          counts={showSidebarCounts}
          selectedIds={selectedIds}
          refreshGroups={creators.refresh}
          onContextGroup={handleCreatorGroupContext}
          onChanged={handleCreatorChanged}
        />
      ) : (
        <FolderStyleContext.Provider value={folderStyleValue}>
        <FolderContext.Provider value={folderContextValue}>
        <FolderTree onBlankMenu={library?.role==="admin"?handleFolderBlankMenu:undefined}
          folders={folderTree}
          loadStatus={treeState === "ready" ? undefined : treeState === "failed" || treeState === "waiting" ? (
            <button type="button" className="error-banner" onClick={() => setTreeState("idle")}>
              {treeState === "waiting" ? "文件夹加载失败，2 秒后重试" : "文件夹加载失败 · 点击重试"}
            </button>
          ) : <div className="index-banner" role="status">正在加载文件夹…</div>}
          selected={trashView ? null : folder}
          totalItemCount={library?.itemCount}
          showTrash={library?.role === "admin"}
          trashSelected={trashView}
          trashCount={library?.trashCount}
          onSelectTrash={handleSelectTrash}
          showCounts={showSidebarCounts}
          doubleClickAction={sidebarDoubleClickAction}
          searchShortcutHint={folderSearchHint}
          onRenameFolder={library?.role === "admin" ? handleRenameFolder : undefined}
          searchInputRef={folderSearchInputRef}
          onContextFolder={library?.role === "admin" ? handleContextFolder : undefined}
          onSelect={handleSelectFolderFromTree}
          dragActive={internalDrag !== null}
          rootAllowDrop={rootAllowDrop}
          forbiddenIds={moveForbiddenIds}
          onFolderDragStart={library?.role === "admin" ? beginInternalDrag : null}
          onFolderDragEnd={endInternalDrag}
          onMoveDrop={handleMoveDropStable}
          tagCount={allTags?.length ?? library?.tagCount}
          onOpenTagManager={library?.role === "share" ? undefined : handleOpenTagManager}
        /></FolderContext.Provider></FolderStyleContext.Provider>
      )}
      <div className="sidebar-mobile-footer">
        <button type="button" className="all-items" onClick={handleOpenSettings}>
          <SettingsIcon size={16} aria-hidden="true" />
          <span>设置</span>
        </button>
      </div>
    </aside>
  );

  const originalsAllowed = !!library && (library.role === "admin" || library.access?.allowOriginalDownload !== false);
  const recognizeSelectedArtist = async () => {
    if (!library || selectedIds.size !== 1 || artistLookupBusy) return;
    const id = [...selectedIds][0]!;
    const item = itemsById.get(id);
    if (!item || !isImageVisualItem(item)) {
      notify("error", "error", "请选择一张图片进行画师识别");
      return;
    }
    setArtistLookupBusy(true);
    try {
      await api("/api/admin/creator-sync", {
        method: "POST",
        headers: { "x-raven-admin": "1" },
        body: JSON.stringify({ profileId: library.profileId, action: "lookup", asset: id }),
      });
      setCenterSection("maintenance");
      setCenter("discovery");
      notify("import", "success", "单图识别完成，结果已载入维护工作台");
    } catch (error) {
      notify("error", "error", error instanceof Error ? error.message : "单图识别失败");
    } finally {
      setArtistLookupBusy(false);
    }
  };
  const copyGalleryItems = async (ids: string[]) => {
    if (!originalsAllowed) return;
    setContextMenu(null);
    const item = ids.length === 1 ? itemsById.get(ids[0]!) : undefined;
    const image = canCopyImage(item);
    try {
      if (window.ravenDesktop?.copyOriginals) {
        const result = await window.ravenDesktop.copyOriginals(ids, image, controls.copyAsJpg);
        if ("error" in result) throw new Error(result.error);
        const message = result.jpgCount
          ? `已复制 ${result.count} 个文件（JPG 图片 ${result.jpgCount} 张）`
          : result.pixels ? "已复制原文件和图片" : "已复制 " + result.count + " 个原文件";
        notify("import", "success", message);
      } else if (image) {
        await copyImage("/media/" + encodeURIComponent(item.id) + "/download" + (trashView && library?.engine === "vault-v1" ? "?deleted=1" : ""));
        notify("import", "success", "已复制原图像素");
      } else {
        notify("error", "error", "复制原文件需要使用新版桌面端");
      }
    } catch (error) {
      notify("error", "error", error instanceof Error ? error.message : "复制失败，请重试");
    }
  };
  const openItemExternalTab = (item: GalleryItem) => {
    if (!originalsAllowed) {
      notify("error", "error", "此分享不允许打开原文件");
      return;
    }
    const url = mediaUrl(item.id, item.modificationTime, "original", mediaAccess) + (trashView ? "&deleted=1" : "");
    window.open(url, "_blank", "noopener,noreferrer");
  };
  const openItemInDefaultApp = async (item: GalleryItem) => {
    if (!originalsAllowed) {
      notify("error", "error", "此分享不允许打开原文件");
      return;
    }
    if (item.ext.toLowerCase() === "url") {
      try {
        let details = itemDetailsCache.get(item.id);
        if (!details) {
          details = await api<ItemDetails>(`/api/items/${encodeURIComponent(item.id)}`);
          if (!trashView) itemDetailsCache.set(item.id, details);
        }
        const sourceUrl = details.sourceUrl?.trim() ?? "";
        if (!/^https?:\/\//i.test(sourceUrl) || !URL.canParse(sourceUrl)) {
          notify("error", "error", "该书签缺少有效的网页链接");
          return;
        }
        window.open(sourceUrl, "_blank", "noopener,noreferrer");
      } catch {
        notify("error", "error", "该书签缺少有效的网页链接");
      }
      return;
    }
    if (window.ravenDesktop?.openOriginal) {
      if (openingOriginalIdsRef.current.has(item.id)) return;
      openingOriginalIdsRef.current.add(item.id);
      try {
        const result = await window.ravenDesktop.openOriginal(item.id, trashView);
        if ("error" in result) notify("error", "error", result.error);
      } catch (error) {
        notify("error", "error", error instanceof Error ? error.message : "无法使用默认软件打开此文件");
      } finally {
        openingOriginalIdsRef.current.delete(item.id);
      }
      return;
    }
    openItemExternalTab(item);
  };
  const handleCopyShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (
      !(event.ctrlKey || event.metaKey) ||
      event.altKey ||
      event.shiftKey ||
      event.key.toLowerCase() !== "c" ||
      event.defaultPrevented ||
      isEditableElement(event.target) ||
      window.getSelection()?.toString()
    )
      return;
    const focused = contextMenu?.kind === "item" ? contextMenu.id : document.activeElement?.closest<HTMLElement>("[data-item-id]")?.dataset.itemId;
    const ids = selected ? [selected.id] : selectionMode ? [...selectedIds] : focused ? [focused] : [];
    if (
      !originalsAllowed ||
      !ids.length ||
      (!window.ravenDesktop?.copyOriginals && (ids.length !== 1 || !canCopyImage(itemsById.get(ids[0]!))))
    )
      return;
    event.preventDefault();
    void copyGalleryItems(ids);
  });
  useEffect(() => {
    const copy = (event: KeyboardEvent) => handleCopyShortcut(event);
    window.addEventListener("keydown", copy, true);
    return () => window.removeEventListener("keydown", copy, true);
    // Effect events are excluded from dependencies in React 19.2.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [draft, setDraft] = useState<CollectionDraft | null>(null);
  draftRef.current = draft;
  const openNote = async (item: GalleryItem) => {
    if (!library || library.role !== "admin" || item.ext !== "txt" || draft) return;
    const epoch = sessionEpoch.current;
    setContextMenu(null);
    try {
      const data = await api<{ text: string; version: string }>(
        "/api/admin/notes/" + encodeURIComponent(item.id) + "?profileId=" + encodeURIComponent(library.profileId),
      );
      if (sessionEpoch.current !== epoch) return;
      closeInspector();
      setDraft(
        (current) =>
          current ?? {
            kind: "edit",
            text: data.text,
            version: data.version,
            id: item.id,
            name: item.name,
            profileId: library.profileId,
          },
      );
    } catch (error) {
      notify("error", "error", error instanceof Error ? error.message : "无法打开笔记");
    }
  };
  const [linkRevision, setLinkRevision] = useState(0);
  const [collectionAction, setCollectionAction] = useState<{
    receipt: CollectionReceipt;
    jobId?: string | null;
  } | null>(null);
  const mediaImport = useMediaImport(async (ids, target) => {
    if (target.profileId !== libraryRef.current?.profileId) return;
    if (target.creatorId) {
      try {
        for (let i = 0; i < ids.length; i += 500) {
          await creatorAction(target.profileId, "assign", {id: target.creatorId, assetUids: ids.slice(i, i + 500)});
        }
        creators.refresh();
      } catch {
        notify("error", "error", "素材已入库，关联创作者失败，请在图库中检查归属");
        await loadLibrary(true);
        return;
      }
    }
    firstPageCache.clear();
    await loadLibrary(true);
    if (target.profileId !== libraryRef.current?.profileId) return;
    await loadPageRef.current(true);
    if (target.profileId === libraryRef.current?.profileId) notify("import", "success", "素材导入已完成");
  });
  const resumeSimilarityCheck = async (): Promise<void> => {
    if (library?.role !== "admin") return;
    try {
      const started = await startSimilarityScan({ resume: true });
      setSimilarityRefreshToken((value) => value + 1);
      notify("import", "success", started.message);
    } catch (error) {
      notify("error", "error", error instanceof Error ? error.message : "无法继续相似度检查");
    }
  };
  const startSimilarityCheck = async (folderId: string | null): Promise<void> => {
    if (library?.role !== "admin") return;
    try {
      const settings = await fetchSimilaritySettings();
      const scoped=folderId?.includes(":");
      if (!scoped && settings.mode === "automatic") {
        const confirmed = window.confirm(
          `将按 ${settings.automaticThreshold.toFixed(settings.automaticThreshold % 1 === 0 ? 0 : 2)}% 阈值检查并把每组非代表图移入回收站。评分素材会保护。继续？`,
        );
        if (!confirmed) return;
      }
      const started = await startSimilarityScan({ folderId,mode:scoped?"manual":undefined });
      setSimilarityRefreshToken((value) => value + 1);
      notify("import", "success", started.message);
    } catch (error) {
      notify("error", "error", error instanceof Error ? error.message : "无法开始相似度检查");
    }
  };

  const handleImport = (entries: ImportEntry[], warnings: CollectWarning[], collect = false): void => {
    if (library?.role !== "admin") return;
    mediaImport.begin(entries, warnings, {
      profileId: library.profileId,
      folderId: folder,
      engine: library.engine,
      collect,
      label: selectedFolder?.name ?? "全部素材",
    });
  };
  const { setHistory } = mediaImport;
  const recent = mediaImport.history.filter(
    (entry) => entry.profileId === library?.profileId && library.role === "admin",
  );
  useEffect(() => {
    setDraft(null);
    setCollectionAction(null);
    setHistory([]);
  }, [library?.profileId, library?.role, setHistory]);

  useClipboardImport(
    library?.role === "admin" && !trashView && selectedIndex === null &&
      !settingsModalOpen && !tagManagerOpen && !moveDialog && !confirmDialog && !draft && !compareAnchor && !compareItems && !libraryAction,
    (entries) => handleImport(entries, [], true),
    (next) => {
      closeInspector();
      setDraft(next);
    },
  );

  const ratingBusy = useRef(false);
  const undoShortcutEnabled = Boolean(
    library?.role === "admin" &&
    !trashView &&
    !compareAnchor && !compareItems &&
    !classifyIds &&
    !moveDialog &&
    !settingsModalOpen &&
    !tagManagerOpen &&
    !draft &&
    !shareDialog && !contextMenu &&
    !libraryAction &&
    !confirmDialog,
  );
  const handleUndoShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      isEditableElement(event.target) ||
      document.querySelector("dialog[open], [aria-modal=true]:not(.lightbox)")
    )
      return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "z" && undoCount) {
      event.preventDefault();
      void undo();
    }
  });
  useEffect(() => {
    if (!undoShortcutEnabled) return;
    const handle = (event: KeyboardEvent) => handleUndoShortcut(event);
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
    // Effect events are excluded from dependencies in React 19.2.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [undoShortcutEnabled]);

  const quickRateShortcutEnabled = Boolean(
    library?.role === "admin" &&
    !trashView &&
    selectedIndex === null &&
    !compareAnchor && !compareItems &&
    !classifyIds &&
    !moveDialog &&
    !inspectorIds &&
    !settingsModalOpen &&
    !tagManagerOpen &&
    !draft &&
    !shareDialog && !contextMenu &&
    !libraryAction,
  );
  const handleQuickRateShortcut = useEffectEvent(async (event: KeyboardEvent) => {
    if (
      !library ||
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      isEditableElement(event.target) ||
      document.querySelector('[aria-modal="true"], dialog[open]')
    )
      return;
    const binding = shortcutBindings.find(
      (entry) =>
        matchesWhen(entry.when, { inputFocused: false, lightboxOpen: false }) && matchesShortcut(event, entry.keys),
    );
    const repeating = !binding && matchesShortcut(event, ["R"]);
    if (!repeating && (!binding || (binding.command !== "classify" && !binding.command.startsWith("rate-")))) return;
    const tile =
      document.querySelector<HTMLElement>(".image-tile:focus-visible") ??
      document.querySelector<HTMLElement>(".image-tile:hover");
    const ids = selectedIds.size ? [...selectedIds] : tile?.dataset.itemId ? [tile.dataset.itemId] : [];
    if (!ids.length) return;
    event.preventDefault();
    if (ratingBusy.current || moving.current) return;
    if (repeating) return repeat(ids);
    if (!binding) return;
    if (binding.command === "classify") return openClassify(ids);
    const rating = Number(binding.command.slice(5));
    const epoch = sessionEpoch.current;
    ratingBusy.current = true;
    try {
      const result = await editBatch({ itemIds: ids, profileId: library.profileId, rating }, record);
      if (epoch !== sessionEpoch.current) return;
      handleBatchItemsUpdated(result.items, { tagsChanged: false });
      if (!result.ok || result.partial) throw new Error(result.error || "部分素材未能保存评分");
      notify("move", "success", rating ? `已为 ${ids.length} 项评 ${rating} 星` : "已清除评分");
    } catch (error) {
      if (epoch === sessionEpoch.current)
        notify("error", "error", error instanceof Error ? error.message : "评分失败");
    } finally {
      ratingBusy.current = false;
    }
  });
  useEffect(() => {
    if (!quickRateShortcutEnabled) return;
    const handle = (event: KeyboardEvent) => void handleQuickRateShortcut(event);
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
    // Effect events are excluded from dependencies in React 19.2.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quickRateShortcutEnabled]);

  const toggleSelected = useCallback((id: string): void =>
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    }), []);
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const afterTrash=useRef<{jobId:string;run:()=>void}|null>(null);
  const applyTrashJobSnapshot = useCallback(
    (next: TrashJobSnapshot, fromUserAction: boolean): void => {
      const prev = lastTrashJobRef.current;
      lastTrashJobRef.current = next;
      const nextJson = JSON.stringify(next);
      if (nextJson !== lastTrashJobJsonRef.current) {
        lastTrashJobJsonRef.current = nextJson;
        setTrashJob(next);
      }

      const refreshGalleryAfterTrash = (refreshTags = false): void => {
        firstPageCache.clear();
        if (refreshTags && allTagsRef.current !== null) refreshTagsSummary();
        void (async () => {
          try {
            await loadLibrary(true, true);
            await loadPageRef.current(true, false, undefined, true);
          } catch {
            // Non-fatal: the next health poll or manual refresh will reconcile.
          }
        })();
      };

      // If a queued job started immediately after the previous active job finished between polls, refresh once.
      if (
        prev !== null &&
        (prev.status === "running" || prev.status === "paused") &&
        prev.jobId &&
        prev.jobId !== next.jobId &&
        finalizedTrashJobIdRef.current !== prev.jobId
      ) {
        finalizedTrashJobIdRef.current = prev.jobId;
        if (afterTrash.current?.jobId === prev.jobId) {
          afterTrash.current = null;
          notify("error", "error", "无法确认全部素材已移入回收站，已保留原分类或档案");
        }
        refreshGalleryAfterTrash(true);
      }

      // Live-update sidebar trash badge count while a job is actively mutating items.
      if (
        next.status === "running" &&
        prev !== null &&
        prev.jobId === next.jobId &&
        next.succeeded > prev.succeeded &&
        Date.now() - lastTrashLiveRefreshAtRef.current >= 2_000
      ) {
        lastTrashLiveRefreshAtRef.current = Date.now();
        void refreshStatus();
      }

      const isTerminal = next.status === "completed" || next.status === "stopped" || next.status === "failed";
      if(isTerminal && afterTrash.current?.jobId===next.jobId){
        const pending=afterTrash.current;
        afterTrash.current=null;
        if(next.status==="completed" && !next.skipped)pending.run();
        else notify("error","error","有素材未移入回收站，已保留原分类或档案");
      }
      if (isTerminal && next.jobId && finalizedTrashJobIdRef.current !== next.jobId) {
        const transitionedFromActive = prev !== null && (prev.status === "running" || prev.status === "paused");
        const freshFinish = fromUserAction || (next.finishedAt !== null && Date.now() - next.finishedAt < 4_000);
        finalizedTrashJobIdRef.current = next.jobId;
        if (transitionedFromActive || freshFinish) {
          refreshGalleryAfterTrash(next.succeeded > 0);
          if (next.status === "completed") {
            if (next.kind === "trash") {
              notify("trash", "success", next.message || `已将 ${next.succeeded.toLocaleString()} 项素材移入回收站`);
            } else if (next.kind === "restore") {
              notify(
                "trash",
                "success",
                next.succeeded > 0 ? `已还原 ${next.succeeded.toLocaleString()} 项素材` : "所选素材已在素材库中",
              );
            } else {
              notify(
                "trash",
                "success",
                next.message ||
                  (next.succeeded > 0 ? `已永久清空 ${next.succeeded.toLocaleString()} 项回收站素材` : "回收站已清空"),
              );
            }
          } else if (next.status === "stopped") {
            notify("trash", "success", next.message || "回收站任务已停止");
          } else {
            notify("error", "error", next.error || "回收站任务执行失败");
          }
        }
      }
    },
    [loadLibrary, notify, refreshStatus, refreshTagsSummary],
  );

  useEffect(() => {
    if (library?.role !== "admin") {
      lastTrashJobRef.current = null;
      lastTrashJobJsonRef.current = "";
      finalizedTrashJobIdRef.current = null;
      setTrashJob(null);
      return;
    }
    const controller = new AbortController();
    const initialTimer = window.setTimeout(() => {
      if (document.hidden || navigator.onLine === false) return;
      void fetchTrashJobStatus(controller.signal)
        .then((res) => {
          if (!controller.signal.aborted) applyTrashJobSnapshot(res.job, false);
        })
        .catch(() => {
          // Initial trash status hydration is best-effort.
        });
    }, 800);
    return () => {
      controller.abort();
      window.clearTimeout(initialTimer);
    };
  }, [applyTrashJobSnapshot, library?.profileId, library?.role]);

  useEffect(() => {
    if (library?.role !== "admin") return;
    const status = trashJob?.status;
    if (status !== "running" && status !== "paused") return;
    const intervalMs = status === "running" ? 500 : 2_000;
    const poller = createResilientPoller({
      initialDelayMs: intervalMs,
      baseBackoffMs: 1_000,
      maxBackoffMs: 30_000,
      async poll(signal) {
        const res = await fetchTrashJobStatus(signal);
        if (signal.aborted) return null;
        applyTrashJobSnapshot(res.job, false);
        if (res.job.status === "running") return 500;
        if (res.job.status === "paused") return 2_000;
        return null;
      },
    });
    return () => {
      poller.stop();
    };
  }, [applyTrashJobSnapshot, library?.role, trashJob?.status]);

  function beginComparison(picked: GalleryItem[]) {
    setContextMenu(null);
    compareOrigin.current = undefined;
    if (!picked.length) {
      notify("error", "error", "请选择可对比的图片");
      return;
    }
    if (picked.length === 1) {
      setQuickPreviewMode(false);
      setSelectedIndex(null);
      setCompareAnchor(picked[0]);
      return;
    }
    setCompareAnchor(null);
    setCompareItems(picked);
  }

  useEffect(() => {
    setCompareAnchor(null);
  }, [library?.profileId, trashView]);

  useEffect(() => {
    if (!compareAnchor) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing ||
          document.querySelector("dialog[open], [aria-modal=true]")) return;
      event.preventDefault();
      setCompareAnchor(null);
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [compareAnchor]);

  const comparison = useCompareDecision(
    library?.role === "admin" ? library.profileId : undefined,
    compareItems, setCompareItems, trashJob, applyTrashJobSnapshot,
    id => setSelectedIds(current => new Set([...current].filter(value => value !== id))),
    message => notify("error", "error", message),
  );

  const toggleCollection = async (receipt: CollectionReceipt) => {
    if (collectionAction || receipt.profileId !== library?.profileId || library.role !== "admin") return;
    setCollectionAction({ receipt });
    try {
      const change = receipt.undone ? restoreItemsFromTrash : moveItemsToTrash;
      const { job } = await change(receipt.ids, receipt.profileId);
      setCollectionAction({ receipt, jobId: job.jobId });
      applyTrashJobSnapshot(job, true);
      if (!receipt.undone) closeInspector();
    } catch (error) {
      setCollectionAction(null);
      notify("error", "error", error instanceof Error ? error.message : "操作失败");
    }
  };
  useEffect(() => {
    if (!collectionAction?.jobId || !trashJob) return;
    if (trashJob.jobId === collectionAction.jobId) {
      if (trashJob.status === "running" || trashJob.status === "paused") return;
      if (trashJob.status === "completed" && trashJob.succeeded === collectionAction.receipt.ids.length) {
        const receipt = collectionAction.receipt;
        if (receipt.linkBatchId) sessionStorage.setItem(receipt.linkBatchId, receipt.undone ? "active" : "undone");
        setHistory((history) =>
          history.map((item) => (item === collectionAction.receipt ? { ...item, undone: !item.undone } : item)),
        );
      }
      setCollectionAction(null);
    }
  }, [collectionAction, trashJob, setHistory]);

  const runTrashControl = useCallback(
    async (action: () => Promise<{ ok: boolean; job: TrashJobSnapshot }>, fallbackError: string): Promise<void> => {
      if (trashControlBusyRef.current || library?.role !== "admin") return;
      trashControlBusyRef.current = true;
      setTrashControlBusy(true);
      try {
        const res = await action();
        applyTrashJobSnapshot(res.job, false);
      } catch (error) {
        notify("error", "error", error instanceof Error ? error.message : fallbackError);
      } finally {
        trashControlBusyRef.current = false;
        setTrashControlBusy(false);
      }
    },
    [applyTrashJobSnapshot, library?.role, notify],
  );

  const emptyTrashActive =
    trashJob?.kind === "empty-trash" && (trashJob.status === "running" || trashJob.status === "paused");

  const confirmDialogRef = useRef(confirmDialog);
  confirmDialogRef.current = confirmDialog;
  const requestTrashAction = useCallback((kind: "trash" | "restore", ids: string[]) => {
    const activeLibrary = libraryRef.current;
    setContextMenu(null);
    if (confirmDialogRef.current || !ids.length || !activeLibrary?.profileId || activeLibrary.role !== "admin") return;
    if (ids.length > MAX_TRASH_SELECTION) {
      const action = kind === "trash" ? "移入回收站" : "还原";
      notify("error", "error", "每次最多" + action + " " + MAX_TRASH_SELECTION.toLocaleString() + " 项，请分批选择");
      return;
    }
    restoreFocusRef.current = contextMenuRef.current
      ? document.querySelector<HTMLElement>(".bulk-select-button")
      : document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setConfirmDialog({ kind, ids });
  }, [notify]);

  const trashSelected = useCallback((ids = [...selectedIdsRef.current]) => requestTrashAction("trash", ids), [requestTrashAction]);
  const restoreSelected = (ids = [...selectedIds]) => requestTrashAction("restore", ids);
  const permanentlyDeleteSelected = (ids = [...selectedIds]): void => {
    setContextMenu(null);
    if (!trashView || confirmDialog || !ids.length || !library?.profileId || library.role !== "admin") return;
    if (ids.length > 500) {
      notify("error", "error", "每次最多永久删除 500 项，请分批选择");
      return;
    }
    restoreFocusRef.current = contextMenu
      ? document.querySelector<HTMLElement>(".bulk-select-button")
      : document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setConfirmDialog({ kind: "delete-selected", ids });
  };
  const openEmptyTrashConfirm = (): void => {
    setContextMenu(null);
    if (confirmDialog || emptyTrashActive || !library?.profileId || library.role !== "admin") return;
    if ((library.trashCount ?? 0) === 0 && items.length === 0) return;
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setConfirmDialog({ kind: "empty-trash" });
  };

  const removeCreatorGroup = async (id: string, name: string): Promise<void> => {
    setContextMenu(null);
    if (!library?.profileId || library.role !== "admin") return;
    if (!window.confirm(`删除分组“${name}”？\n分组内的创作者和作品均会保留。`)) return;
    try {
      await api("/api/admin/creators", {
        method: "POST",
        headers: { "x-raven-admin": "1" },
        body: JSON.stringify({ profileId: library.profileId, action: "deleteGroup", id }),
      });
      if (creatorSelection.kind === "group" && creatorSelection.id === id) {
        setCreatorSelection({ kind: "all" });
      }
      refreshCreators();
      notify("trash", "success", `已删除分组“${name}”`);
    } catch (error) {
      notify("error", "error", error instanceof Error ? error.message : "分组删除失败");
    }
  };

  const removeFolder = async (id: string, name: string): Promise<void> => {
    setContextMenu(null);
    if (folderDeletionPending.current) return;
    if(library?.role!=="admin")return;
    const deletedFolderIds = new Set<string>();
    const collectFolderIds = (folders: Folder[]): void => {
      for (const current of folders) {
        deletedFolderIds.add(current.id);
        collectFolderIds(current.children ?? []);
      }
    };
    const deletedTree = findFolder(library.folders, id);
    if (deletedTree) collectFolderIds([deletedTree]);
    folderDeletionPending.current = true;
    try {
      await deleteFolder(id, library.profileId);
      setSelectedIds(new Set());
      firstPageCache.clear();
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "文件夹删除失败");
      folderDeletionPending.current = false;
      return;
    }
    try {
      await triggerIndexSync();
      firstPageCache.clear();
      const refreshedLibrary = await loadLibrary(true, true);
      if (!refreshedLibrary) throw new Error("素材库文件夹快照尚未更新，请刷新页面");
      const selectedFolder = folderRef.current;
      const targetFolder =
        selectedFolder &&
        (deletedFolderIds.has(selectedFolder) || !findFolder(refreshedLibrary.folders, selectedFolder))
          ? null
          : selectedFolder;
      if (targetFolder !== selectedFolder) setFolder(targetFolder);
      else await loadPageRef.current(true, false, targetFolder);
      notify("trash", "success", `已删除文件夹“${name}”`);
    } catch (error) {
      const selectedFolder = folderRef.current;
      if (selectedFolder && deletedFolderIds.has(selectedFolder)) setFolder(null);
      setLoadError(`文件夹已删除，但画廊刷新失败：${error instanceof Error ? error.message : "请刷新页面"}`);
    } finally {
      folderDeletionPending.current = false;
    }
  };

  const menuItem = contextMenu?.kind === "item" ? itemsById.get(contextMenu.id) : undefined;
  const menuDetails = useMenuDetails(!trashView ? menuItem?.id : undefined);
  const multi = !!menuItem && selectedIds.has(menuItem.id) && selectedIds.size > 1;
  const menuItems = multi ? items.filter((i) => selectedIds.has(i.id)) : menuItem ? [menuItem] : [];
  const menuIds = menuItems.map((i) => i.id);
  const [menuBusy, setMenuBusy] = useState(false);
  const menuLiked = multi
    ? menuItems.every((i) => i.favorite)
    : (menuItem?.favorite ?? menuDetails?.tags.includes("收藏"));
  const menuFolder = contextMenu?.kind === "folder" ? findFolder(folderTree, contextMenu.id) : null;
  const menuExpanded = contextMenu?.kind === "folder" && contextMenu.expanded;
  const menuError = (e: unknown) => notify("error", "error", e instanceof Error ? e.message : "操作失败");

  useEffect(() => () => selectRequest.current?.abort(), [galleryScrollResetKey, library?.profileId]);
  function clearList() {
    selectRequest.current?.abort();
    setSelectedIds(new Set());
    setSelectionMode(false);
  }
  function clearSelection() {
    clearList();
    closeInspector();
  }
  async function selectList() {
    if (loading || pageAbort.current || !items.length) return;
    selectRequest.current?.abort();
    const controller = new AbortController();
    selectRequest.current = controller;
    try {
      const result = await collectSelectAllItems({
        initialItems: items,
        initialCursor: cursor,
        signal: controller.signal,
        fetchPage: async (nextCursor, limit) => {
          const params = galleryPageParams({
            creatorQuery, creatorMode, activeWork, sort, sortOrder, shuffleSeed, includeSubfolders, trashView,
            folder, debouncedQuery, shapes, customShapeWidth, customShapeHeight, appliedColor, appliedColorAccuracy,
            cursor: nextCursor,
          }, false);
          params.set("limit", String(limit));
          return api<ItemPage>(`/api/items?${params}`, { signal: controller.signal });
        },
      });
      if (result.aborted) return;
      if (cursor) {
        setItems(result.items);
        setCursor(result.nextCursor);
        setHasMore(Boolean(result.nextCursor));
      }
      setSelectionMode(true);
      setSelectedIds(new Set(result.selectedIds));
      if (result.truncated) {
        notify("move", "success", `已全选前 ${result.selectedIds.length.toLocaleString()} 项（达到单次全选上限，请缩小筛选范围后继续）`);
      }
    } catch (error) {
      if (!controller.signal.aborted) menuError(error);
    } finally {
      if (selectRequest.current === controller) selectRequest.current = null;
    }
  }
  function renameInline(id: string, nodes = folderTree) {
    setTreeCommand({
      ids: new Set(
        findFolderTrail(nodes, id)
          .slice(0, -1)
          .map((n) => n.id),
      ),
      expand: true,
      rename: id,
    });
  }
  async function createFolder(parentId: string | null) {
    if (!library) return;
    try {
      const siblings = parentId ? (findFolder(folderTree, parentId)?.children ?? []) : folderTree;
      let name = "新建文件夹";
      for (let i = 2; siblings.some((n) => n.name === name); i++) name = "新建文件夹 " + i;
      const { id } = await api<{ id: string }>("/api/folders", {
        method: "POST",
        headers: { "x-raven-admin": "1" },
        body: JSON.stringify({ name, parentId, profileId: library.profileId }),
      });
      const next = await loadLibrary(true, true);
      if (next && findFolder(next.folders, id)) renameInline(id, next.folders);
      else notify("import", "success", "已创建文件夹，等待索引刷新");
    } catch (e) {
      menuError(e);
    }
  }
  function pickFiles(target: string | null) {
    if (!library) return;
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.onchange = () => {
      if (!input.files?.length || libraryRef.current?.profileId !== library.profileId) return;
      const { entries, warnings } = collectFromFileList(input.files);
      mediaImport.begin(entries, warnings, {
        profileId: library.profileId,
        folderId: target,
        creatorId: selectedCreator?.id,
        engine: library.engine,
        collect: false,
        label: target ? (findFolder(folderTree, target)?.name ?? "文件夹") : selectedCreator?.name ?? "全部素材",
      });
    };
    input.click();
  }
  async function quickEdit(patch: { rating?: number; addTags?: string[]; removeTags?: string[] }) {
    if (library?.role !== "admin" || menuBusy || !menuIds.length) return;
    setMenuBusy(true);
    try {
      const result = await editBatch({ itemIds: menuIds, profileId: library.profileId, ...patch }, record);
      if (libraryRef.current?.profileId !== library.profileId) return;
      handleBatchItemsUpdated(result.items, {
        tagsChanged: Boolean(patch.addTags?.length || patch.removeTags?.length),
      });
      if (!result.ok || result.partial) throw new Error(result.error || "部分素材保存失败");
    } catch (e) {
      menuError(e);
    } finally {
      setMenuBusy(false);
    }
  }
  const exportItems = (input: Parameters<typeof exportZip>[0]) => exportZip(input).catch(menuError);
  async function syncCreators(targets: string[], full = false) {
    if (!library) return;
    try {
      const { request: requestSync } = await import("./components/CreatorSyncControls");
      const batch = Array.from(crypto.getRandomValues(new Uint8Array(16)),
        (byte) => byte.toString(16).padStart(2, "0")).join("");
      let offset = 0;
      for (let i = 0; i < targets.length; i += 500) {
        await requestSync(library.profileId, targets[i]!, "enqueue", {
          kind: "sync",
          batch,
          offset,
          total: targets.length,
          targets: targets.slice(i, i + 500),
          ...(full ? { full: true } : {}),
        });
      offset = i + targets.slice(i, i + 500).length;
      }
      notifySyncActivityChanged();
      notify("import", "success", "已加入同步队列");
    } catch (e) {
      menuError(e);
    }
  }
  const [creatorEdit, setCreatorEdit] = useState<CreatorEdit>();
  const [removal, setRemoval] = useState<{ kind: "folder" | "creator" | "source"; id: string; name: string } | null>(
    null,
  );
  const removalPresence = usePresence(removal, 150);
  function chooseRemoval(kind: "folder" | "creator" | "source", id: string, name: string) {
    setRemoval({ kind, id, name });
  }

  async function removeScope(withItems: boolean) {
    if (!library || !removal) return;
    const { kind, id, name } = removal;
    setRemoval(null);
    const remove = async () => {
      if (libraryRef.current?.profileId !== library.profileId) return;
      if (kind === "folder") return removeFolder(id, name);
      await creatorAction(library.profileId, "deleteCreator", { id });
      setCreatorSelection({ kind: "all" });
      await refreshCreators();
    };
    try {
      if (withItems) {
        const scoped = await scopeItems(
          kind === "folder" ? { folder: id, includeSubfolders: "true", type: "all" } : { creators: id },
        );
        if (scoped.length > MAX_TRASH_SELECTION) throw new Error("素材过多，请分批移入回收站");
        if (libraryRef.current?.profileId !== library.profileId) return;
        if (scoped.length) {
          setConfirmDialog({
            kind: "trash",
            ids: scoped.map((i) => i.id),
            afterSuccess: () => void remove().catch(menuError),
          });
          return;
        }
      }
      await remove();
    } catch (e) {
      menuError(e);
    }
  }
  const handleAppKeyShortcut = useEffectEvent((e: KeyboardEvent) => {
    if (
      !authenticated ||
      !library ||
      e.defaultPrevented ||
      e.isComposing ||
      e.repeat ||
      isEditableElement(e.target) ||
      selected ||
      compareItems ||
      compareAnchor ||
      draft ||
      center ||
      document.querySelector("dialog[open],[aria-modal=true]")
    )
      return;
    const id = menuItem?.id ?? focusedItemId;
    const folderId = menuFolder?.id ?? folder;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && window.getSelection()?.toString()) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && k === "a") void selectList();
    else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && k === "d") clearList();
    else if (e.key === "Escape" && selectionMode && !contextMenu && !onlineGalleryOpen && !internalDrag &&
      !settingsModalOpen && !tagManagerOpen && !trashDialogOpen && !classifyIds && !moveDialog) clearSelection();
    else if (e.key === "F5") handleRefreshView();
    else if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && k === "n" && library?.role === "admin" && !creatorMode) void createFolder(folderId);
    else if (e.key === "F2" && folderId && library?.role === "admin") renameInline(folderId);
    else if (k === "i" && id && !e.ctrlKey && !e.metaKey && !e.altKey && library?.role === "admin")
      openInspector(selectedIds.has(id) ? [...selectedIds] : [id]);
    else if (
      (e.key === "Delete" || (isMacPlatform() && e.metaKey && !e.ctrlKey && !e.altKey && e.key === "Backspace")) &&
      (!contextMenu || menuItem) &&
      !trashView &&
      library?.role === "admin" &&
      (id || selectedIds.size)
    )
      trashSelected(id && !selectedIds.has(id) && (menuItem || !selectedIds.size) ? [id] : [...selectedIds]);
    else if (e.key === " " && menuItem) setSelectedIndex(items.indexOf(menuItem));
    else return;
    setContextMenu(null);
    e.preventDefault();
  });
  useEffect(() => {
    const key = (e: KeyboardEvent) => handleAppKeyShortcut(e);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
    // Effect events are excluded from dependencies in React 19.2.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!authenticated || library?.role !== "admin") return;
    if (/^\/share\//.test(window.location.pathname)) return;
    if (sessionStorage.getItem("confirm-library-deletion")) {
      setSettingsInitialSection("index");
      setSettingsModalOpen(true);
      return;
    }
    let cancelled = false;
    let retry: number | undefined;
    const loadSetup = async (attempt: number) => {
      try {
        const res = await api<SetupCenterResponse>("/api/admin/setup-center", { cache: "no-store" });
        if (cancelled) return;
        setSetupCenter(res);
        if (res.shouldShowWizard) setSetupWizardOpen(true);
      } catch {
        if (!cancelled && attempt < 2) retry = window.setTimeout(() => void loadSetup(attempt + 1), 1500);
      }
    };
    const initialTimer = window.setTimeout(() => void loadSetup(0), 1200);
    return () => {
      cancelled = true;
      window.clearTimeout(initialTimer);
      window.clearTimeout(retry);
    };
  }, [authenticated, library?.role]);

  const dismissUpgradeBanner = useCallback(async () => {
    const epoch = sessionEpoch.current;
    setSetupCenter(prev => prev && { ...prev, showUpgradeBanner: false });
    try {
      const next = await api<SetupCenterResponse>("/api/admin/setup-center/state", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
        body: JSON.stringify({ dismissBanner: true }),
      });
      if (epoch === sessionEpoch.current) setSetupCenter(next);
    } catch {
      if (epoch === sessionEpoch.current) notify("error", "error", "未能保存提示关闭状态");
    }
  }, [notify]);

  const handleSimilarityMerge = useCallback((count: number) => {
    firstPageCache.clear();
    setSimilarityRefreshToken(value => value + 1);
    notify("import", "success", `合并完成，${count} 张副本已移入回收站`);
    void loadLibrary(true, true).then(() => loadPageRef.current(true, false, undefined, true))
      .catch(() => notify("error", "error", "合并已完成，请刷新图库"));
  }, [loadLibrary, notify]);

  const handleResumeSimilarity = useCallback(() => {
    void resumeSimilarityCheckRef.current();
  }, []);
  const resumeSimilarityCheckRef = useRef(resumeSimilarityCheck);
  resumeSimilarityCheckRef.current = resumeSimilarityCheck;

  const handleOpenTasks = useCallback(() => {
    setOnlineGalleryOpen(false);
    setCenter("tasks");
  }, []);
  const handleOpenIndexSettings = useCallback(() => {
    setSelectedIndex(null);
    closeDrawers();
    setSettingsInitialSection("index");
    setSettingsModalOpen(true);
  }, [closeDrawers]);
  const handleSelectCreatorFromBar = useCallback((id: string) => {
    const active = libraryRef.current;
    if (!active) return;
    setTrashView(false);
    setCreatorProfile(active.profileId);
    setOpenWork(null);
    setCreatorSelection({ kind: "people", ids: [id] });
  }, []);
  const handleNotifyError = useCallback((message: string) => notify("error", "error", message), [notify]);

  const galleryActionRefs = useRef({
    loadPage,
    items,
    compareAnchor,
    creatorMode,
    trashView,
    draft,
    openNote,
    openInspector,
    openItemExternalTab,
    openItemInDefaultApp,
    originalsAllowed,
    mediaAccess,
    inspectorOpen,
    clearList,
    handleImport,
    startSimilarityCheck,
    refreshCreators,
    restoreSelected,
    clearFilters,
    setFolder,
    setTrashView,
    setOpenWork,
    setCreatorSelection,
    setSelectionMode,
    setSelectedIds,
    setContextMenu,
    setQuery,
    setSearchError,
    setShapes,
    setCustomShapeWidth,
    setCustomShapeHeight,
    setTopBarHidden,
  });
  galleryActionRefs.current = {
    loadPage,
    items,
    compareAnchor,
    creatorMode,
    trashView,
    draft,
    openNote,
    openInspector,
    openItemExternalTab,
    openItemInDefaultApp,
    originalsAllowed,
    mediaAccess,
    inspectorOpen,
    clearList,
    handleImport,
    startSimilarityCheck,
    refreshCreators,
    restoreSelected,
    clearFilters,
    setFolder,
    setTrashView,
    setOpenWork,
    setCreatorSelection,
    setSelectionMode,
    setSelectedIds,
    setContextMenu,
    setQuery,
    setSearchError,
    setShapes,
    setCustomShapeWidth,
    setCustomShapeHeight,
    setTopBarHidden,
  };

  const handleGalleryLoadMore = useCallback(() => {
    void galleryActionRefs.current.loadPage(false);
  }, []);
  const handleGallerySelect = useCallback((index: number, options?: { quickPreview?: boolean; originRect?: DOMRect }) => {
    const r = galleryActionRefs.current;
    const item = r.items[index];
    if (r.compareAnchor) {
      if (!item || item.id === r.compareAnchor.id || !isImageVisualItem(item)) return;
      compareOrigin.current = options?.originRect;
      setCompareItems([r.compareAnchor, item]);
      setCompareAnchor(null);
      return;
    }
    if (r.creatorMode && !options?.quickPreview && item?.work) {
      setOpenWork(item.work.id);
      return;
    }
    if (
      !options?.quickPreview &&
      item?.ext === "txt" &&
      !r.trashView &&
      libraryRef.current?.role === "admin" &&
      !r.draft
    ) {
      void r.openNote(item);
      return;
    }
    if (!options?.quickPreview && item?.ext === "url" && !r.trashView && !r.draft) {
      setDraft(null);
      r.openInspector([item.id]);
      return;
    }
    lightboxOriginRef.current = options?.originRect;
    setQuickPreviewMode(Boolean(options?.quickPreview));
    setSelectedIndex(index);
  }, []);
  const handleGalleryOpenExternal = useCallback((item: GalleryItem) => {
    galleryActionRefs.current.openItemExternalTab(item);
  }, []);
  const handleGalleryOpenDefaultApp = useCallback((item: GalleryItem) => {
    void galleryActionRefs.current.openItemInDefaultApp(item);
  }, []);
  const handleGalleryMiddleClickPlugin = useCallback((item: GalleryItem) => {
    const r = galleryActionRefs.current;
    if (!r.originalsAllowed) {
      notify("error", "error", "此分享不允许复制原文件链接");
      return;
    }
    const url = new URL(
      mediaUrl(item.id, item.modificationTime, "original", r.mediaAccess),
      window.location.origin,
    ).toString();
    if (!navigator.clipboard?.writeText) {
      notify("error", "error", "当前非 HTTPS 环境，浏览器不支持直接复制剪贴板");
      return;
    }
    void navigator.clipboard.writeText(url).then(
      () => notify("move", "success", `已复制“${item.name}”的原图链接`),
      () => notify("error", "error", "复制链接失败，请检查浏览器剪贴板权限"),
    );
  }, [notify]);
  const handleGalleryFocusItem = useCallback((itemId: string | null) => {
    focusedItemIdRef.current = itemId;
    if (inspectorOpenRef.current) {
      setFocusedItemId(itemId);
      if (itemId) setInspectorIds([itemId]);
    }
  }, []);
  const handleGalleryMarqueeSelect = useCallback((ids: Set<string>) => {
    selectRequest.current?.abort();
    setSelectedIds(ids);
    setSelectionMode(ids.size > 0);
    setContextMenu(null);
  }, []);
  const handleGalleryCanvasMenu = useCallback((x: number, y: number, scroll: number) => {
    setContextMenu({ kind: "canvas", x, y, scroll });
  }, []);
  const handleGalleryContextItem = useCallback((id: string, x: number, y: number) => {
    selectRequest.current?.abort();
    setFocusedItemId(id);
    if (galleryActionRefs.current.inspectorOpen) {
      setInspectorIds(selectedIdsRef.current.has(id) ? [...selectedIdsRef.current] : [id]);
    }
    if (!selectedIdsRef.current.has(id)) galleryActionRefs.current.clearList();
    setContextMenu({ kind: "item", id, x, y });
  }, []);
  const handleTopBarImport = useCallback((entries: ImportEntry[], warnings: CollectWarning[]) => {
    galleryActionRefs.current.handleImport(entries, warnings);
  }, []);
  const handleTopBarCollect = useCallback((kind: "note" | "links" | "txt" | "url") => {
    const r = galleryActionRefs.current;
    if (r.draft) {
      notify("error", "error", "请先保存或关闭当前收藏");
      return;
    }
    closeInspector();
    if (kind === "txt" || kind === "url") {
      r.clearFilters();
      setQuery("ext:" + kind);
      return;
    }
    setDraft({ kind, text: "" });
  }, [closeInspector, notify]);
  const handleTopBarToggleSelectionMode = useCallback(() => {
    setCompareAnchor(null);
    setSelectionMode((value) => !value);
    setSelectedIds(new Set());
    setContextMenu(null);
  }, []);
  const handleTopBarTrashSelected = useCallback(() => {
    void trashSelected();
  }, [trashSelected]);
  const handleTopBarRestoreSelected = useCallback(() => {
    galleryActionRefs.current.restoreSelected();
  }, []);
  const handleTopBarExitTrash = useCallback(() => {
    setTrashView(false);
    setFolder(null);
  }, []);
  const handleTopBarQueryChange = useCallback((value: string) => {
    setQuery(value);
    setSearchError(null);
  }, []);
  const handleTopBarClearShapes = useCallback(() => {
    setShapes([]);
    setCustomShapeWidth("");
    setCustomShapeHeight("");
  }, []);
  const handleTopBarSelectRoot = useCallback(() => {
    setOpenWork(null);
    setCreatorSelection({ kind: "all" });
  }, []);
  const handleTopBarLibraryMenu = useCallback((x: number, y: number) => {
    setContextMenu({ kind: "library", x, y });
  }, []);
  const handleTopBarToggleTopBar = useCallback(() => {
    setTopBarHidden((value) => !value);
  }, []);
  const handleTopBarPointerEnter = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return;
    topBarPointerInsideRef.current = true;
    if (isAutoChromeRef.current) {
      clearTopBarHideTimer();
      setTopBarAutoOpen(true);
    }
  }, [clearTopBarHideTimer]);
  const handleTopBarPointerLeave = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return;
    topBarPointerInsideRef.current = false;
    if (isAutoChromeRef.current) scheduleTopBarAutoHide();
  }, [scheduleTopBarAutoHide]);
  const handleTopBarFocusCapture = useCallback(() => {
    if (isAutoChromeRef.current) clearTopBarHideTimer();
  }, [clearTopBarHideTimer]);
  const handleTopBarBlurCapture = useCallback((event: React.FocusEvent<HTMLDivElement>) => {
    if (!isAutoChromeRef.current) return;
    const nextFocused = event.relatedTarget as Node | null;
    if (!nextFocused || !topBarRef.current?.contains(nextFocused)) {
      scheduleTopBarAutoHide();
    }
  }, [scheduleTopBarAutoHide]);
  const handleToggleGroupWorks = useCallback(() => {
    setGroupWorks((value) => !value);
  }, []);
  const workView = useMemo(
    () => (creatorMode && !activeWork ? { grouped: groupWorks, toggle: handleToggleGroupWorks } : undefined),
    [activeWork, creatorMode, groupWorks, handleToggleGroupWorks],
  );
  useEffect(() => {
    if (creatorMode) preloadCreatorProfile();
  }, [creatorMode]);

  const needsArtistFont = creatorMode || !!selectedCreator || onlineGalleryOpen || center !== null;
  useEffect(() => {
    if (needsArtistFont) void import("./fonts-artist.css");
  }, [needsArtistFont]);

  const showCreatorHeader = creatorMode && !activeWork && !trashView && !!selectedCreator && !!library;
  const showUnreadHeader = creatorMode && !activeWork && !trashView && creatorSelection.kind === "unread"
    && !!library && !!creators.directory?.unread;
  const headerSelection = showCreatorHeader ? selectedIds : null;
  const headerCount = showCreatorHeader ? items.length : 0;
  const galleryHeader = useMemo(() => {
    if (showCreatorHeader && headerSelection && selectedCreator && library) {
      return (
        <Suspense fallback={null}>
        <CreatorProfile
          key={selectedCreator.id}
          profileId={library.profileId}
          person={selectedCreator}
          initialCover={initialCover?.creatorId === selectedCreator.id ? initialCover : undefined}
          refreshGroups={creators.refresh}
          groups={creators.directory?.groups ?? []}
          filter={creatorSelection.kind === "people" ? creatorSelection.filter ?? "all" : "all"}
          onFilter={(filter) => setCreatorSelection({ kind: "people", ids: [selectedCreator.id], filter })}
          tasksOpen={center !== null}
          onReview={() => setCenter("review")}
          onOpenTasks={() => setCenter("tasks")}
          loaded={headerCount}
          grouped={groupWorks}
          selectedIds={headerSelection}
          mediaAccess={mediaAccess}
          onChanged={() => galleryActionRefs.current.refreshCreators()}
          onSimilarity={(id) => void galleryActionRefs.current.startSimilarityCheck(id)}
        />
        </Suspense>
      );
    }
    if (showUnreadHeader && library) {
      return <ReadFeedButton key={library.profileId} profileId={library.profileId} unreadOnly onChanged={() => galleryActionRefs.current.refreshCreators()} />;
    }
    return null;
  }, [showCreatorHeader, showUnreadHeader, center, creatorSelection, creators.directory?.groups, creators.refresh, groupWorks,
    headerCount, library, mediaAccess, selectedCreator, headerSelection, initialCover]);
  const galleryEmptyContent = useMemo(() => {
    if (unreadView && !emptyStateAction) return false;
    if (
      !emptyStateAction &&
      !creatorMode &&
      library?.role === "admin" &&
      library.index.expected === 0 &&
      (library.index.phase === "ready" || library.index.phase === "idle")
    ) {
      return <FirstImport disabled={mediaImport.busy || collectingFiles} onImport={handleTopBarImport} />;
    }
    return null;
  }, [collectingFiles, creatorMode, emptyStateAction, handleTopBarImport, library?.index.expected, library?.index.phase, library?.role, mediaImport.busy, unreadView]);
  const subfolderChildren = selectedFolder?.children ?? EMPTY_FOLDERS;

  if (authenticated === null)
    return (
      <DesktopWindowFrame>
        {bootstrapError ? (
          <main className="service-recovery-shell">
            <section className="service-recovery-panel" aria-labelledby="service-recovery-title">
              <RavenMark />
              <div>
                <p className="eyebrow">Raven</p>
                <h1 id="service-recovery-title">暂时无法连接服务</h1>
                <p className="service-recovery-error" role="alert">
                  {bootstrapError}
                </p>
                <p className="service-recovery-copy">当前登录会话会保留。服务恢复后，重试即可继续使用。</p>
              </div>
              <div className="service-recovery-actions">
                <button type="button" className="service-recovery-primary" onClick={() => void loadBootstrap()}>
                  重试连接
                </button>
                <button type="button" className="service-recovery-secondary" onClick={() => window.location.reload()}>
                  重新载入页面
                </button>
              </div>
            </section>
            <p className="login-footnote">若托盘显示服务已停止，可在托盘菜单中选择“重新启动服务”。</p>
          </main>
        ) : (
          <div className="boot-screen">
            <span />
          </div>
        )}
      </DesktopWindowFrame>
    );
  if (!authenticated || library?.role === "share" || library?.role === "guest") {
    const shareMatch = /^\/share\/([A-Za-z0-9_-]{40,64})$/.exec(window.location.pathname);
    if (shareMatch) {
      return (
        <DesktopWindowFrame>
          <Suspense fallback={null}>
            <ShareLanding
              token={shareMatch[1]!}
              // Start a clean gallery so the previous session's filters and caches cannot cross scopes.
              onAuthenticated={() => window.location.replace("/")}
            />
          </Suspense>
        </DesktopWindowFrame>
      );
    }
  }
  if (!authenticated) {
    return (
      <DesktopWindowFrame>
        <Suspense fallback={null}>
          <Login
            onAuthenticated={() => {
              // Invalidate the anonymous bootstrap request started on first render.
              // Its late 401 must not reset a session established by this login.
              sessionEpoch.current += 1;
              void loadBootstrap();
            }}
          />
        </Suspense>
      </DesktopWindowFrame>
    );
  }

  return (
    <DesktopWindowFrame
      libraryName={library?.name}
      onLibraryAction={(kind) => setLibraryAction({ kind })}
      isAdmin={library?.role === "admin"}
      lightboxOpen={Boolean((selected && selectedIndex !== null) || (compareItems && compareItems.length > 0))}
    >
      <div
        className={`app-shell ${sidebarOpen || browsePanelOpen ? "has-mobile-drawer" : ""} ${selectionMode ? "has-selection" : ""} ${chrome.isAutoMode ? "is-chrome-auto" : ""} ${screening && selected ? "has-review-bar" : ""}`}
        onPointerDown={handleDrawerPointerDown}
        onPointerMove={handleDrawerPointerMove}
        onPointerUp={handleDrawerPointerUp}
        onPointerCancel={cancelDrawerSwipe}
        onDragStart={(event) => {
          // In-page images must never start a native file drag, or the OS would
          // treat it as an import. Internal item/folder drags start on buttons.
          if (event.target instanceof HTMLImageElement) event.preventDefault();
        }}
        onDragOver={(event) => {
          if (dragCarriesInternalMove(event.dataTransfer.types)) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "none";
            return;
          }
          if (!dragHasExternalFiles(event.dataTransfer)) return;
          event.preventDefault();
          if (library?.role === "admin") setDraggingFiles(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDraggingFiles(false);
        }}
        onDrop={(event) => {
          if (dragCarriesInternalMove(event.dataTransfer.types)) {
            event.preventDefault();
            endInternalDrag();
            return;
          }
          if (!dragHasExternalFiles(event.dataTransfer)) return;
          event.preventDefault();
          setDraggingFiles(false);
          if (library?.role !== "admin" || collectionPending.current) return;
          if (mediaImport.busy) {
            handleImport([], []);
            return;
          }
          const collected = collectFromDrop(event.dataTransfer);
          collectionPending.current = true;
          setCollectingFiles(true);
          void collected
            .start()
            .then(({ entries, warnings }) => handleImport(entries, warnings))
            .finally(() => {
              collectionPending.current = false;
              setCollectingFiles(false);
            });
        }}
      >
        <nav className="poteto-rail" ref={railRef} aria-label="Poteto 导航">
          <div className="rail-domain">
            <button
              className={center === null && !onlineGalleryOpen ? "rail-button is-active" : "rail-button"}
              type="button"
              aria-label="图库"
              title="图库"
              onClick={() => {
                setOnlineGalleryOpen(false);
                setCenter(null);
              }}
            >
              <Images size={17} />
              <span>图库</span>
            </button>
            {library?.role === "admin" && (
              <button
                className={onlineGalleryOpen ? "rail-button is-active" : "rail-button"}
                type="button"
                aria-label="在线画廊"
                title="在线画廊"
                onClick={() => {
                  setOnlineGalleryOpen(true);
                  setCenter(null);
                  setSidebarOpen(false);
                }}
              >
                <Globe2 size={17} />
                <span>画廊</span>
              </button>
            )}
          </div>
          {canBrowseCreators && (
            <>
              <div className="rail-divider" />
              <div className="rail-domain">
                <button
                  className={
                    center === "discovery" && centerSection === "import" ? "rail-button is-active" : "rail-button"
                  }
                  type="button"
                  aria-label="导入"
                  title="导入与识别"
                  onClick={() => {
                    setOnlineGalleryOpen(false);
                    setCenterSection("import");
                    setCenter("discovery");
                    setSidebarOpen(false);
                  }}
                >
                  <Download size={17} />
                  <span>导入</span>
                </button>
                <button
                  className={center === "review" ? "rail-button is-active" : "rail-button"}
                  type="button"
                  aria-label={"待审核 " + reviewCount}
                  title={"待审核 " + reviewCount}
                  onClick={() => {
                    setOnlineGalleryOpen(false);
                    setCenter("review");
                  }}
                >
                  <ShieldCheck size={17} />
                  <span>审核{reviewCount || ""}</span>
                </button>
                <button
                  className={center === "tasks" ? "rail-button is-active" : "rail-button"}
                  type="button"
                  aria-label="同步记录"
                  title="同步记录与后台任务"
                  onClick={() => {
                    setOnlineGalleryOpen(false);
                    setCenter("tasks");
                  }}
                >
                  <ListTodo size={17} />
                  <span>记录</span>
                </button>
              </div>
            </>
          )}
          <button
            className="rail-button rail-settings"
            type="button"
            aria-label="设置"
            title="设置"
            onClick={handleOpenSettings}
          >
            <SettingsIcon size={17} />
            <span>设置</span>
          </button>
        </nav>
        {!onlineGalleryOpen && sidebar}
        {!onlineGalleryOpen && !chrome.isAutoMode && sidebarResize}
        {browsePanelOpen && (
          <Suspense fallback={null}>
            <MobileBrowsePanel
              open={browsePanelOpen}
              query={query}
              color={color}
              colorAccuracy={colorAccuracy}
              shapes={shapes}
              customShapeWidth={customShapeWidth}
              customShapeHeight={customShapeHeight}
              supportsPublication={supportsPublication}
              sort={sort}
              sortOrder={sortOrder}
              viewMode={viewMode}
              display={galleryDisplay}
              folderSelected={Boolean(folder)}
              includeSubfolders={includeSubfolders}
              count={items.length}
              onClose={() => setBrowsePanelOpen(false)}
              onQueryChange={(value) => {
                setQuery(value);
                setSearchError(null);
              }}
              onColorChange={setColor}
              onColorAccuracyChange={setColorAccuracy}
              onToggleShape={toggleShape}
              onCustomShapeWidthChange={setCustomShapeWidth}
              onCustomShapeHeightChange={setCustomShapeHeight}
              onClearShapes={() => {
                setShapes([]);
                setCustomShapeWidth("");
                setCustomShapeHeight("");
              }}
              onSortChange={handleSortFieldChange}
              onSortOrderChange={setSortOrder}
              onReshuffle={() => setShuffleSeed(randomSeed())}
              onViewModeChange={setViewMode}
              onDisplayChange={setGalleryDisplay}
              onIncludeSubfoldersChange={setIncludeSubfolders}
              onClearAll={() => {
                setQuery("");
                setSearchError(null);
                setColor("");
                setShapes([]);
                setCustomShapeWidth("");
                setCustomShapeHeight("");
              }}
            />
          </Suspense>
        )}
        {scrimPresence.mounted && (
          <button className="drawer-scrim" data-presence={scrimPresence.state} aria-label="关闭菜单" onClick={closeDrawers} />
        )}
        <main
          className="workspace"
          onPointerDown={(event) => {
            if (contextMenu) setContextMenu(null);
            if (!isWidescreen && chrome.isAutoMode && topBarAutoOpen) {
              const target = event.target as Node | null;
              const insideTopBar = Boolean(target && topBarRef.current?.contains(target));
              const onEdgeTrigger = target instanceof Element && Boolean(target.closest(".chrome-edge-trigger"));
              if (!insideTopBar && !onEdgeTrigger && !settingsOpenRef.current) {
                setTopBarAutoOpen(false);
              }
            }
          }}
        >
          <Activity mode={onlineGalleryOpen ? "hidden" : "visible"}>
          {library && library.role !== "admin" && (
            <div
              role="status"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                padding: "6px 14px",
                fontSize: 12,
                borderBottom: "1px solid var(--line)",
                background: "color-mix(in srgb, var(--accent) 8%, var(--surface))",
                color: "var(--text-primary)",
              }}
            >
              <span>
                {library.role === "share"
                  ? `分享只读模式 · ${library.access?.shareName ?? "已授权目录"}`
                  : "访客只读模式 · 仅限授权文件夹"}
                {library.access?.allowOriginalDownload === false ? " · 已禁止下载原图" : ""}
              </span>
              <button
                type="button"
                className="security-button"
                style={{ padding: "3px 10px", fontSize: 12 }}
                onClick={() => {
                  void api("/api/auth/logout", { method: "POST" }).finally(() => resetSessionState());
                }}
              >
                退出
              </button>
            </div>
          )}
          {library?.role === "admin" && setupCenter?.showUpgradeBanner && !setupWizardOpen && (
            <div className="setup-upgrade-banner" role="status">
              <span>
                检测到已有图库配置，新版本已加入配置中心（已就绪 {setupCenter.counts.ready} / 需注意 {setupCenter.counts.attention}）。
              </span>
              <div className="setup-upgrade-banner-actions">
                <button
                  type="button"
                  className="security-button"
                  style={{ padding: "3px 10px", fontSize: 12 }}
                  onClick={() => {
                    void dismissUpgradeBanner();
                    setSettingsInitialSection("setup");
                    setSettingsModalOpen(true);
                  }}
                >
                  打开配置中心
                </button>
                <button
                  type="button"
                  className="security-button"
                  style={{ padding: "3px 10px", fontSize: 12 }}
                  onClick={() => void dismissUpgradeBanner()}
                >
                  知道了
                </button>
              </div>
            </div>
          )}
          <TopBar
            isAdmin={library?.role === "admin"}
            importBusy={mediaImport.busy || collectingFiles}
            onImport={handleTopBarImport}
            onCollect={handleTopBarCollect}
            selectionMode={selectionMode && !compareAnchor}
            selectedCount={selectedIds.size}
            onToggleSelectionMode={handleTopBarToggleSelectionMode}
            onTrashSelected={handleTopBarTrashSelected}
            trashView={trashView}
            onRestoreSelected={handleTopBarRestoreSelected}
            onExitTrash={handleTopBarExitTrash}
            query={query}
            onQueryChange={handleTopBarQueryChange}
            searchError={searchError}
            folder={folder}
            includeSubfolders={includeSubfolders}
            onToggleIncludeSubfolders={setIncludeSubfolders}
            supportsPublication={supportsPublication} sort={sort}
            sortOrder={sortOrder}
            onSortChange={handleSortFieldChange}
            onSortOrderChange={setSortOrder}
            display={galleryDisplay}
            onDisplayChange={setGalleryDisplay}
            sidebarVisible={sidebarVisible}
            onToggleSidebar={handleToggleSidebar}
            inspectorVisible={inspectorOpen}
            onToggleInspector={handleToggleInspector}
            onResetView={handleResetView}
            onRefresh={handleRefreshView}
            refreshing={viewRefreshing}
            workView={workView}
            artistTitle={!!selectedCreator && !selectedCreator.topic}
            title={creatorMode ? creatorTitle : title}
            onLibraryMenu={
              !creatorMode && !window.ravenDesktop && library?.role === "admin"
                ? handleTopBarLibraryMenu
                : undefined
            }
            folderTrail={folderTrail}
            onSelectFolder={creatorMode ? handleTopBarSelectRoot : setFolder}
            count={items.length}
            hasMore={hasMore}
            index={library?.index ?? null}
            onOpenSidebar={openSidebar}
            onOpenBrowsePanel={openBrowsePanel}
            onOpenSettings={handleOpenSettings}
            activeFilterCount={activeFilterCount}
            activeFilters={activeFilters}
            onRemoveFilter={removeFilter}
            onClearFilters={clearFilters}
            shapes={shapes}
            customShapeWidth={customShapeWidth}
            customShapeHeight={customShapeHeight}
            shapeCountsKey={`${debouncedQuery}\0${trashView ? "__trash__" : (folder ?? "")}\0${includeSubfolders}\0${appliedColor}\0${appliedColorAccuracy}`}
            loadShapeCounts={loadShapeCounts}
            onToggleShape={toggleShape}
            onCustomShapeWidthChange={setCustomShapeWidth}
            onCustomShapeHeightChange={setCustomShapeHeight}
            onClearShapes={handleTopBarClearShapes}
            color={color}
            colorAccuracy={colorAccuracy}
            onColorChange={setColor}
            onColorAccuracyChange={setColorAccuracy}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
            theme={theme}
            onToggleTheme={toggleTheme}
            topBarHidden={chrome.topBarHidden}
            showTopBarFloatingButton={chrome.showTopBarFloatingButton}
            onToggleTopBar={handleTopBarToggleTopBar}
            isAutoMode={chrome.isAutoMode}
            topBarAutoOpen={topBarAutoOpen}
            topBarRef={topBarRef}
            onTopBarPointerEnter={handleTopBarPointerEnter}
            onTopBarPointerLeave={handleTopBarPointerLeave}
            onTopBarFocusCapture={handleTopBarFocusCapture}
            onTopBarBlurCapture={handleTopBarBlurCapture}
          />
          {chrome.showLeftEdgeTrigger && (
            <div className="chrome-edge-trigger is-left" aria-hidden="true" onPointerEnter={revealSidebarAuto} />
          )}
          {chrome.showTopEdgeTrigger && (
            <button
              type="button"
              className="chrome-edge-trigger is-top"
              aria-label="显示顶部栏"
              title="显示顶部栏"
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") revealTopBarAuto();
              }}
              onClick={revealTopBarAuto}
            />
          )}
          {trashView && library?.role === "admin" && (
            <div className="trash-banner">
              <div className="trash-banner-info">
                <Trash2 size={15} aria-hidden="true" />
                <span>回收站 · 共 {(library.trashCount ?? items.length).toLocaleString()} 项素材</span>
                {library?.engine === "eagle" && <small>还原或清空前请先关闭 Eagle</small>}
              </div>
              <button
                type="button"
                className="trash-empty-button"
                disabled={emptyTrashActive || ((library.trashCount ?? 0) === 0 && items.length === 0)}
                onClick={openEmptyTrashConfirm}
              >
                <Trash2 size={14} />
                <span>
                  {emptyTrashActive ? (trashJob?.status === "paused" ? "清空已暂停" : "后台清空中…") : "清空回收站"}
                </span>
              </button>
            </div>
          )}
          {indexMessage && (
            <div className="index-banner">
              <span className="pulse-dot" />
              {indexMessage}
            </div>
          )}
          {activeWork && (
            <div className="active-filters">
              <button type="button" onClick={() => setOpenWork(null)}>
                返回聚合视图
              </button>
              <span>按页浏览全部图片，暂不应用筛选和排序</span>
              <button
                type="button"
                disabled={workBusy}
                onClick={() => {
                  if (window.confirm("解散这件作品？图片及其创作者归属会保留。")) void changeWork("splitWork");
                }}
              >
                解散作品
              </button>
            </div>
          )}
          {loadError && (
            <button className="error-banner" onClick={() => void loadPage(items.length === 0)}>
              {loadError} · 点击重试
            </button>
          )}
          {!trashView && (
            <SubfolderGallery
              key={folder}
              showAll={subfolderView}
              onShowAllChange={setShowAllSubfolders}
              folders={subfolderChildren}
              deferredCovers={library?.deferredCovers}
              onSelect={setFolder}
              mediaAccess={mediaAccess}
              dragActive={internalDrag !== null}
              forbiddenIds={moveForbiddenIds}
              onFolderDragStart={library?.role === "admin" ? beginInternalDrag : null}
              onFolderDragEnd={endInternalDrag}
              onMoveDrop={handleMoveDropStable}
            />
          )}
          {!trashView &&
            selectedFolder &&
            (selectedFolder.children?.length ?? 0) === 0 &&
            (parentFolder?.children?.length ?? 0) > 0 && (
              <button className="parent-folder-jump" onClick={() => setFolder(parentFolder?.id ?? null)}>
                <FolderUp size={15} />
                <span>查看上一级的 {parentFolder?.children?.length.toLocaleString()} 个子文件夹</span>
              </button>
            )}
          {!subfolderView && (
            <Gallery
              header={galleryHeader}
              originalsAllowed={originalsAllowed}
              thumbnailWidth={thumbnailWidth}
              thumbnailBackground={thumbnailBackground}
              supportsThumbnailVariants={library?.engine === "eagle"}
              previewPreferences={previewPrefs}
              items={items}
              hasMore={hasMore}
              loading={loading}
              onLoadMore={handleGalleryLoadMore}
              compareAnchorId={compareAnchor?.id}
              onSelect={handleGallerySelect}
              onOpenExternal={handleGalleryOpenExternal}
              onOpenDefaultApp={handleGalleryOpenDefaultApp}
              onMiddleClickPlugin={handleGalleryMiddleClickPlugin}
              controls={controls}
              keyboardShortcutsBlocked={
                Boolean(libraryAction || creatorEdit || removal || confirmDialog || contextMenu) ||
                selectedIndex !== null ||
                compareAnchor !== null || compareItems !== null ||
                settingsModalOpen ||
                tagManagerOpen ||
                trashDialogOpen ||
                classifyIds !== null ||
                moveDialog !== null ||
                draft !== null
              }
              mediaAccess={mediaAccess}
              onRefreshMediaAccess={refreshMediaAccess}
              viewMode={viewMode}
              display={galleryDisplay}
              onFocusItem={handleGalleryFocusItem}
              scrollResetKey={galleryScrollResetKey}
              onAtTopChange={setGalleryAtTop}
              onScrollTopChange={handleGalleryScrollTopChange}
              selectionMode={selectionMode && !compareAnchor}
              selectedIds={selectedIds}
              onToggleSelected={toggleSelected}
              onMarqueeSelect={handleGalleryMarqueeSelect}
              canEditBookmarks={library?.role==="admin"}
              contextId={menuItem?.id}
              onCanvasMenu={!compareAnchor ? handleGalleryCanvasMenu : undefined}
              onContextItem={!compareAnchor ? handleGalleryContextItem : null}
              emptyStateAction={emptyStateAction}
              emptyContent={galleryEmptyContent}
              sourceFolderId={moveSourceFolderId}
              onItemDragStart={!compareAnchor && library?.role === "admin" && !trashView ? beginInternalDrag : null}
              onItemDragEnd={endInternalDrag}
            />
          )}
          {!subfolderView && (
            <SelectionIsland
              count={selectionMode && !compareAnchor ? selectedIds.size : 0}
              allLoaded={items.length > 0 && selectedIds.size >= items.length && items.every(item => selectedIds.has(item.id))}
              selectLoaded={() => {
                selectRequest.current?.abort();
                setSelectedIds(new Set(items.map(item => item.id)));
              }}
              clear={clearSelection}
              compare={() => beginComparison(items.filter(item => selectedIds.has(item.id) && isImageVisualItem(item)))}
              recognizing={artistLookupBusy}
              grouping={workBusy}
              convert={canBrowseCreators && !trashView ? () => setCenter("convert") : undefined}
              group={canBrowseCreators && !trashView && !activeWork ? () => changeWork("createWork") : undefined}
              {...(library?.role === "admin" && (trashView ? {
                restore: () => restoreSelected(),
                remove: () => permanentlyDeleteSelected(),
              } : {
                edit: () => openInspector([...selectedIds]),
                classify: () => openClassify([...selectedIds]),
                recognize: recognizeSelectedArtist,
                addToLibrary: () => setLibraryAction({ kind: "items", ids: [...selectedIds] }),
                remove: () => trashSelected(),
              }))}
            />
          )}
          <StatusBar
            profileId={library?.profileId}
            mediaAccess={mediaAccess}
            isAdmin={library?.role === "admin"}
            canBrowseCreators={canBrowseCreators}
            activity={creatorActivity}
            justFinished={justFinishedSync}
            index={library?.index ?? null}
            sourceState={sourceState}
            onOpenTasks={handleOpenTasks}
            onOpenIndexSettings={handleOpenIndexSettings}
            onSelectCreator={handleSelectCreatorFromBar}
            onActivityMutated={notifySyncActivityChanged}
            onNotifyError={handleNotifyError}
          />
          </Activity>
          {onlineGalleryOpen && (
            <Suspense fallback={null}>
              <OnlineGallery
                key={"online:" + library.profileId}
                vault={library.engine === "vault-v1"}
                profileId={library.profileId}
                folders={library.folders}
                onClose={() => setOnlineGalleryOpen(false)}
                onImported={() => {
                  firstPageCache.clear();
                  void loadLibrary(true, true)
                    .then(() => loadPageRef.current(true))
                    .catch((error) => setLoadError(String(error)));
                }}
              />
            </Suspense>
          )}
          {center && canBrowseCreators && (
            <Suspense fallback={null}>
              <CreatorCenter
                onTools={(id, title) => {
                  setToolSource({ profileId: library.profileId, id, title });
                  setCenter(null);
                  setSettingsInitialSection("tools");
                  setSettingsModalOpen(true);
                }}
                onNetwork={() => {
                  setCenter(null);
                  setSettingsInitialSection("network");
                  setSettingsModalOpen(true);
                }}
                key={"center:" + library.profileId + center + centerSection}
                initial={center}
                mediaAccess={mediaAccess}
                reviewCount={reviewCount}
                taskUpdated={taskUpdated}
                section={centerSection}
                profileId={library.profileId}
                selected={creatorMode && creatorSelection.kind === "people" ? creatorSelection.ids : []}
                assets={[...selectedIds]}
                onClose={() => setCenter(null)}
                onReviewCount={setReviewCount}
                onSelect={(id) => {
                  setTrashView(false);
                  setCreatorProfile(library.profileId);
                  setOpenWork(null);
                  setCreatorSelection({ kind: "people", ids: [id] });
                }}
                onChanged={() => {
                  if (libraryRef.current?.profileId !== library.profileId) return;
                  firstPageCache.clear();
                  void loadLibrary(true, true)
                    .then(() => loadPageRef.current(true))
                    .catch((error) => setLoadError(String(error)));
                }}
              />
            </Suspense>
          )}
          {compareAnchorPresence.mounted && compareAnchorPresence.value && (
            <div className="compare-anchor" data-presence={compareAnchorPresence.state} role="status">
              <img src={mediaUrl(compareAnchorPresence.value.id, compareAnchorPresence.value.modificationTime, "thumbnail", mediaAccess)} alt="" />
              <span title={compareAnchorPresence.value.name}>图 1 · {compareAnchorPresence.value.name}</span>
              <strong>请选择图 2</strong>
              <button type="button" onClick={() => setCompareAnchor(null)}>取消 <kbd>Esc</kbd></button>
            </div>
          )}
          {shareDialog && library?.role === "admin" && (
            <ShareDialog {...shareDialog} close={() => setShareDialog(null)} />
          )}
          {contextMenu && library && (
            <Suspense fallback={null}>
            <ContextMenu {...contextMenu} onClose={() => setContextMenu(null)}>
              {contextMenu.kind === "library" && (
                <>
                  <Row icon={FolderOpen} run={() => setLibraryAction({ kind: "open" })}>
                    打开已有素材库…
                  </Row>
                  <Row icon={Library} run={() => setLibraryAction({ kind: "merge" })}>
                    合并其他库到当前库…
                  </Row>
                </>
              )}
              {contextMenu.kind === "canvas" && (
                <CanvasRows
                  display={galleryDisplay}
                  change={setGalleryDisplay}
                  mode={viewMode}
                  layout={setViewMode}
                  supportsPublication={supportsPublication}
                  sort={sort}
                  order={sortOrder}
                  sortBy={handleSortFieldChange}
                  direction={setSortOrder}
                  all={selectList}
                  clear={selectedIds.size ? clearList : undefined}
                  refresh={handleRefreshView}
                  importFiles={library.role === "admin" && !trashView ? () => pickFiles(folder) : undefined}
                  create={folder && library.role === "admin" ? () => createFolder(folder) : undefined}
                  sync={selectedCreator && selectedCreator.provider ? () => syncCreators([selectedCreator.id]) : undefined}
                  scroll={contextMenu.scroll}
                />
              )}
              {contextMenu.kind === "root" && (
                <>
                  <Row icon={FolderPlus} run={() => createFolder(null)}>
                    新建根文件夹
                  </Row>
                  <Divider />
                  <Row icon={ChevronsDown} run={() => setTreeCommand(folderCommand(library.folders, true))}>
                    展开全部
                  </Row>
                  <Row icon={ChevronsUp} run={() => setTreeCommand(folderCommand(library.folders, false))}>
                    折叠全部
                  </Row>
                </>
              )}
              {contextMenu.kind === "folder" && menuFolder && (
                <>
                  <Row icon={FolderPlus} hint="Shift+N" run={() => createFolder(menuFolder.id)}>
                    新建子文件夹
                  </Row>
                  <Row icon={CloudUpload} disabled={mediaImport.busy} run={() => pickFiles(menuFolder.id)}>
                    导入素材到此文件夹…
                  </Row>
                  <Divider />
                  <Row icon={Pencil} hint="F2" run={() => renameInline(menuFolder.id)}>
                    重命名
                  </Row>
                  <Row
                    icon={Palette}
                    sub={<FolderPalette storage={styleKey + menuFolder.id} onChange={() => setStyleRevision((n) => n + 1)} />}
                  >
                    更改图标与颜色
                  </Row>
                  <Row icon={FolderInput} run={() => openFolderMoveDialog(menuFolder.id)}>
                    移动到文件夹…
                  </Row>
                  <Row
                    icon={BookCopy}
                    run={() => setLibraryAction({ kind: "folder", folderId: menuFolder.id, name: menuFolder.name })}
                  >
                    添加到其他素材库…
                  </Row>
                  <Divider />
                  <Row icon={Sparkles} run={() => startSimilarityCheck(menuFolder.id)}>
                    检查相似图片
                  </Row>
                  {!!menuFolder.children?.length && (
                    <Row
                      icon={menuExpanded ? ChevronsUp : ChevronsDown}
                      run={() => setTreeCommand(folderCommand([menuFolder], !menuExpanded))}
                    >
                      {menuExpanded ? "折叠" : "展开"}所有子文件夹
                    </Row>
                  )}
                  <Row
                    icon={FolderIcon}
                    run={() =>
                      navigator.clipboard.writeText(
                        menuFolder.path ||
                          findFolderTrail(library.folders, menuFolder.id)
                            .map((n) => n.name)
                            .join("/"),
                      )
                    }
                  >
                    复制文件夹路径
                  </Row>
                  <Row
                    icon={Download}
                    run={() => exportItems({ folder: menuFolder.id, includeSubfolders: "true", type: "all" })}
                  >
                    导出文件夹…
                  </Row>
                  {library.role === "admin" && !trashView &&
                    <ShareRow target={{ kind: "folder", id: menuFolder.id, name: menuFolder.name }} open={openShare} />}
                  <Divider />
                  <Row icon={Trash2} danger run={() => chooseRemoval("folder", menuFolder.id, menuFolder.name)}>
                    删除文件夹…
                  </Row>
                </>
              )}
              {contextMenu.kind === "item" && menuItem && (
                <>
                  {multi && <SelectionHeader count={menuIds.length} />}
                  {library.role !== "admin" ? (
                    <>
                      <Row icon={Eye} hint="Space" run={() => setSelectedIndex(items.indexOf(menuItem))}>
                        预览大图
                      </Row>
                      <Divider />
                      <MediaRows item={menuItem} details={menuDetails} allowed={originalsAllowed} />
                    </>
                  ) : (
                    <>
                      {!trashView && (
                        <>
                          <QuickBar
                            rating={menuItems.every((i) => i.rating === menuItem.rating) ? menuItem.rating : 0}
                            disabled={menuBusy}
                            onRate={(rating) => quickEdit({ rating })}
                            liked={menuLiked}
                            onLike={
                              menuLiked !== undefined
                                ? () => quickEdit(menuLiked ? { removeTags: ["收藏"] } : { addTags: ["收藏"] })
                                : undefined
                            }
                          />
                          <Divider />
                        </>
                      )}
                      {trashView ? (
                        <>
                          <Row icon={RotateCcw} run={() => restoreSelected(menuIds)}>还原素材</Row>
                          <Row icon={Trash2} danger run={() => permanentlyDeleteSelected(menuIds)}>永久删除所选…</Row>
                        </>
                      ) : (
                        <>
                          {!multi && menuItem.ext === "txt" && (
                            <Row icon={Pencil} run={() => openNote(menuItem)}>
                              编辑笔记…
                            </Row>
                          )}
                          {!multi && (
                            <Row
                              icon={Eye}
                              hint="Space"
                              run={() => {
                                setQuickPreviewMode(false);
                                setSelectedIndex(items.indexOf(menuItem));
                              }}
                            >
                              预览大图
                            </Row>
                          )}
                          {(!multi || menuIds.length === 2) && (
                            <Row
                              icon={Columns2}
                              active={multi}
                              disabled={!menuItems.every(isImageVisualItem)}
                              run={() => beginComparison(menuItems)}
                            >
                              {multi ? "并排对比所选 2 项" : "并排对比…"}
                            </Row>
                          )}
                          {!multi && (
                            <Row
                              icon={Sparkles}
                              disabled={!isImageVisualItem(menuItem)}
                              run={() => startSimilarityCheck("item:" + menuItem.id)}
                            >
                              查看相似图片
                            </Row>
                          )}
                          {menuIds.length <= 2 && <Divider />}
                          <Row icon={Pencil} hint="I" run={() => openInspector(menuIds)}>
                            {multi ? "批量编辑标签…" : "编辑信息 / 标签…"}
                          </Row>
                          <Row icon={Zap} run={() => openClassify(menuIds)}>
                            快速分类…
                          </Row>
                          <Row icon={FolderInput} run={() => openItemMoveDialog(menuItem.id)}>
                            移动到文件夹…
                          </Row>
                          <Row icon={BookCopy} run={() => setLibraryAction({ kind: "items", ids: menuIds })}>
                            添加到其他素材库…
                          </Row>
                          {multi && (
                            <Row icon={Download} run={() => exportItems(menuItems)}>
                              批量导出…
                            </Row>
                          )}
                        </>
                      )}
                      <Row
                        icon={SquareCheck}
                        run={() => {
                          if (selectedIds.has(menuItem.id)) return clearList();
                          setSelectionMode(true);
                          toggleSelected(menuItem.id);
                        }}
                      >
                        {multi ? "取消全部选择" : selectedIds.has(menuItem.id) ? "移出选择" : "加入选择"}
                      </Row>
                      {!multi && (
                        <>
                          <Divider />
                          <MediaRows item={menuItem} details={menuDetails} allowed={originalsAllowed} />
                          {!trashView && <ShareRow target={{ kind: "file", id: menuItem.id, name: menuItem.name }} open={openShare} />}
                        </>
                      )}
                      {!trashView && (
                        <>
                          <Divider />
                          <Row icon={Trash2} danger hint="Del" run={() => trashSelected(menuIds)}>
                            {multi ? "将所选 " + menuIds.length + " 项移入回收站…" : "移入回收站…"}
                          </Row>
                        </>
                      )}
                    </>
                  )}
                </>
              )}
              {(contextMenu.kind === "creator" || contextMenu.kind === "creator-group") && creators.directory && (
                <CreatorRows
                  key={contextMenu.id}
                  directory={creators.directory}
                  profileId={library.profileId}
                  openShare={canBrowseCreators && !trashView ? openShare : undefined}
                  group={contextMenu.kind === "creator-group"}
                  id={contextMenu.id}
                  refresh={refreshCreators}
                  sync={syncCreators}
                  removeGroup={removeCreatorGroup}
                  remove={chooseRemoval}
                  similar={startSimilarityCheck}
                  report={menuError}
                  review={() => setCenter("review")}
                  edit={setCreatorEdit}
                />
              )}
            </ContextMenu>
            </Suspense>
          )}
          {library?.role === "admin" && trashJob && trashJob.status !== "idle" && (
            <Suspense fallback={null}>
              <TrashProgress
                job={trashJob}
                controlBusy={trashControlBusy}
                onPause={() => void runTrashControl(pauseTrashJob, "暂停回收站任务失败")}
                onResume={() => void runTrashControl(resumeTrashJob, "继续回收站任务失败")}
                onStop={() => void runTrashControl(stopTrashJob, "停止回收站任务失败")}
                onDismiss={() => void runTrashControl(dismissTrashJob, "关闭回收站任务进度失败")}
              />
            </Suspense>
          )}
          <SimilarityMonitor
            key={"similarity:" + library?.profileId}
            onMerged={canBrowseCreators ? handleSimilarityMerge : undefined}
            enabled={library?.role === "admin"}
            refreshToken={similarityRefreshToken}
            mediaAccess={mediaAccess}
            onTrash={trashSelected}
            onResume={handleResumeSimilarity}
          />
          {library?.role === "admin" && (
            <LinkProgress
              key={"links:" + library.profileId}
              profileId={library.profileId}
              revision={linkRevision}
              history={recent}
              busy={!!collectionAction || trashJob?.status === "running" || trashJob?.status === "paused"}
              onBookmarks={(batch) => {
                if (draft) {
                  notify("error", "error", "请先保存或关闭当前收藏");
                  return;
                }
                clearFilters();
                setTrashView(false);
                setCreatorProfile(null);
                setFolder(batch.folderId);
                setQuery("ext:url");
              }}
              onComplete={(batch) => {
                const ids = batch.tasks.flatMap((task) => (task.itemId ? [task.itemId] : []));
                const { profileId, folderId, label } = batch;
                if (ids.length)
                  setHistory((previous) =>
                    [
                      {
                        ids,
                        profileId,
                        folderId,
                        label,
                        linkBatchId: batch.id,
                        undone: sessionStorage.getItem(batch.id) === "undone",
                      },
                      ...previous.filter((item) => item.linkBatchId !== batch.id),
                    ].slice(0, 20),
                  );
                firstPageCache.clear();
                void loadLibrary(true).then(() => loadPageRef.current(true)).catch(error => setLoadError(String(error)));
              }}
              onUndo={(receipt) => void toggleCollection(receipt)}
              onEdit={(receipt) => {
                if (draft) {
                  notify("error", "error", "请先保存或关闭当前收藏");
                  return;
                }
                setDraft(null);
                openInspector(receipt.ids);
              }}
            />
          )}
          {library?.role === "admin" && (mediaImport.target?.profileId === library.profileId || collectingFiles) && (
            <Suspense fallback={null}>
              <ImportProgress
                history={recent.filter((entry) => !entry.linkBatchId)}
                latest={recent.find((entry) => entry.ids === mediaImport.lastIds)}
                actionBusy={!!collectionAction || trashJob?.status === "running" || trashJob?.status === "paused"}
                onUndo={(receipt) => void toggleCollection(receipt)}
                onEdit={(receipt) => {
                  if (draft) {
                    notify("error", "error", "请先保存或关闭当前收藏");
                    return;
                  }
                  openInspector(receipt.ids);
                }}
                records={mediaImport.records}
                warnings={mediaImport.warnings}
                message={collectingFiles ? "正在读取文件夹…" : mediaImport.message}
                target={mediaImport.target?.label ?? ""}
                busy={mediaImport.busy || collectingFiles}
                onCancel={mediaImport.cancelable ? mediaImport.cancel : null}
                onRetry={mediaImport.retry}
                onDismiss={mediaImport.dismiss}
              />
            </Suspense>
          )}
          {draggingFilesPresence.mounted && (
            <div className="import-drop-hint" data-presence={draggingFilesPresence.state} aria-live="polite">
              <strong>{mediaImport.busy ? "请等待当前导入完成" : "松开即可导入"}</strong>
              <span>
                {selectedFolder?.name ?? "全部素材"} · 保留文件夹层级{library?.engine === "eagle" && " · Eagle 离线也可导入"}
              </span>
            </div>
          )}
        </main>
        {selected && selectedIndex !== null && (
          <Suspense fallback={null}>
            <Lightbox
              originRect={lightboxOriginRef.current}
              originalsAllowed={originalsAllowed}
              thumbnailWidth={thumbnailWidth}
              thumbnailQuality={galleryDisplay.thumbnailQuality}
              supportsThumbnailVariants={library?.engine === "eagle"}
              item={selected}
              onTrash={!trashView&&library?.role==="admin"?()=>trashSelected([selected.id]):undefined}
              onProfileImage={async(id,slot)=>{if(!library)return;try{await creatorAction(library.profileId,"profileImage",{id,slot,assetUid:selected.id,position:50});creators.refresh();notify("import","success","已更新创作者图片");}catch(e){menuError(e);}}}
              currentIndex={selectedIndex + 1}
              itemCount={items.length}
              hasMoreItems={hasMore}
              hasPrevious={selectedIndex > 0}
              hasNext={selectedIndex < items.length - 1}
              onPrevious={() => setSelectedIndex((value) => (value === null ? null : Math.max(0, value - 1)))}
              onNext={() => {
                if (selectedIndex === items.length - 1 && hasMore) setPendingNext(selected.id);
                else setSelectedIndex((value) => (value === null ? null : Math.min(items.length - 1, value + 1)));
                if (selectedIndex >= items.length - 4 && hasMore && !loading) void loadPage(false);
              }}
              onClose={() => {
                setQuickPreviewMode(false);
                setSelectedIndex(null);
              }}
              wheelAction={controls.wheelAction}
              spacebarAction={controls.spacebarAction}
              quickPreview={quickPreviewMode}
              shortcutBindings={shortcutBindings}
              previewPreferences={previewPrefs}
              onSelectFolder={(folderId) => {
                setTrashView(false);
                setCreatorProfile(null);
                setFolder(folderId);
                setQuickPreviewMode(false);
                setSelectedIndex(null);
                setSidebarOpen(false);
                setBrowsePanelOpen(false);
              }}
              onRestore={
                trashView && library?.role === "admin"
                  ? (id) => {
                      setQuickPreviewMode(false);
                      setSelectedIndex(null);
                      restoreSelected([id]);
                    }
                  : undefined
              }
              onSelectColor={(hex) => {
                setQuickPreviewMode(false);
                setSelectedIndex(null);
                setOpenWork(null);
                setColor(hex);
                setAppliedColor(hex);
                setAppliedColorAccuracy(colorAccuracy);
                closeDrawers();
              }}
              onSelectTag={(tag) => {
                appendTagQuery(tag);
                setQuickPreviewMode(false);
                setSelectedIndex(null);
                closeDrawers();
              }}
              mediaAccess={mediaAccess}
              onRefreshMediaAccess={refreshMediaAccess}
              isAdmin={library?.role === "admin"}
              profileId={library?.profileId}
              allTags={allTags ?? []}
              onNeedTags={ensureTags}
              onClassify={!trashView && library?.role === "admin" ? openClassify : undefined}
              record={record}
              onEditing={setEditing}
              review={{
                active: screening,
                decision: decisions.get(selected.id),
                rejected: rejectedCount,
                start: () => setScreening(true),
                finish: finishScreening,
                decide: (value) => {
                  const before = decisions.get(selected.id);
                  record([{ kind: "decision", id: selected.id, before }]);
                  if (value) mark(selected.id, value);
                },
                busy: isMoving || !!pendingNext,
                canUndo: undoCount > 0,
                undo,
                repeat: () => repeat([selected.id]),
                names: repeatNames,
              }}
              folderRevision={folderRevision}
              onItemUpdated={handleSingleItemUpdated}
              onAnnotationCountChange={handleAnnotationCountChange}
              onOpenCompare={current => beginComparison([current])}
            />
          </Suspense>
        )}
        {compareItems && compareItems.length > 0 && (
          <Suspense fallback={null}>
            <CompareView
              origin={compareOrigin.current}
              originalsAllowed={originalsAllowed}
              thumbnailWidth={thumbnailWidth}
              supportsThumbnailVariants={library?.engine === "eagle"}
              items={compareItems}
              availableItems={items}
              mediaAccess={mediaAccess}
              key={library?.profileId}
              onKeep={library?.role === "admin" && !trashView ? comparison.keep : undefined}
              busy={comparison.busy}
              removedId={comparison.receipt?.removed.id}
              onOpenLightbox={(target) => {
                const idx = items.findIndex(entry => entry.id === target.id);
                if (idx >= 0) {
                  setCompareItems(null);
                  setSelectedIndex(idx);
                }
              }}
              onChangeItems={setCompareItems}
              onClose={() => setCompareItems(null)}
            />
          </Suspense>
        )}
        {draft && library?.role === "admin" && (!trashView || draft.kind === "edit") && (
          <Suspense fallback={null}>
            <CollectionPanel
              key={draft.kind === "edit" ? draft.id : draft.kind}
              draft={draft}
              destination={selectedFolder?.name ?? "全部素材"}
              onClose={() => setDraft(null)}
              onLinks={async (links) => {
                await api("/api/admin/links", {
                  method: "POST",
                  headers: { "x-raven-admin": "1" },
                  body: JSON.stringify({
                    profileId: library.profileId,
                    folderId: folder,
                    links,
                    label: selectedFolder?.name ?? "全部素材",
                  }),
                });
                setLinkRevision((n) => n + 1);
                setDraft(null);
              }}
              onEdit={async (text) => {
                if (draft.kind !== "edit" || draft.profileId !== library.profileId) throw new Error("活动库已切换");
                await api(
                  "/api/admin/notes/" +
                    encodeURIComponent(draft.id) +
                    "?profileId=" +
                    encodeURIComponent(draft.profileId),
                  {
                    method: "PUT",
                    headers: { "x-raven-admin": "1" },
                    body: JSON.stringify({ text, version: draft.version }),
                  },
                );
                itemDetailsCache.delete(draft.id);
                firstPageCache.clear();
                setDraft(null);
                notify("import", "success", "笔记已保存");
                await loadLibrary(true);
                await loadPageRef.current(true);
              }}
              onSave={(entries) => {
                handleImport(entries, [], true);
                setDraft(null);
              }}
            />
          </Suspense>
        )}
        {!draft && !onlineGalleryOpen && inspectorPresence.mounted && library && (
          <div className="presence-contents" data-presence={inspectorPresence.state} inert={inspectorPresence.exiting || undefined}>
          <Suspense fallback={null}>
            <ItemInspectorPanel
              key={effectiveInspectorIds.join(",")}
              itemIds={effectiveInspectorIds}
              thumbnailWidth={thumbnailWidth}
              supportsThumbnailVariants={library?.engine === "eagle"}
              onMove={
                library.role === "admin" && !trashView && effectiveInspectorIds.length > 0
                  ? () => {
                      const receipt = recent.find((entry) => entry.ids === effectiveInspectorIds);
                      setMoveDialog({
                        kind: "item",
                        itemIds: effectiveInspectorIds,
                        sourceFolderId: receipt ? receipt.folderId : moveSourceFolderId,
                      });
                      setMoveError(null);
                      closeInspector();
                    }
                  : undefined
              }
              itemsById={itemsById}
              mediaAccess={mediaAccess}
              isAdmin={library.role === "admin"}
              profileId={library.profileId}
              allTags={allTags ?? []}
              onNeedTags={ensureTags}
              onClose={closeInspector}
              onSelectFolder={(folderId) => {
                setCreatorProfile(null);
                setFolder(folderId);
                closeInspector();
              }}
              onSelectTag={(tag) => {
                appendTagQuery(tag);
                closeInspector();
              }}
              record={record}
              onEditing={setEditing}
              onSingleUpdated={handleSingleItemUpdated}
              onBatchUpdated={handleBatchItemsUpdated}
              onNotify={(kind, message) => notify(kind === "error" ? "error" : "move", kind, message)}
            />
          </Suspense>
          </div>
        )}
        {tagManagerPresence.mounted && library && (
          <div className="presence-contents" data-presence={tagManagerPresence.state} inert={tagManagerPresence.exiting || undefined}>
          <Suspense fallback={null}>
            <TagManagerModal
              isAdmin={library.role === "admin"}
              profileId={library.profileId}
              onClose={() => setTagManagerOpen(false)}
              onSelectTag={(tag) => {
                appendTagQuery(tag);
              }}
              onSelectUntagged={() => {
                setQuery("无:标签");
                setSearchError(null);
              }}
              onTagsLoaded={handleTagsLoaded}
              onTagsMutated={handleTagsOverviewMutated}
              onNotify={(kind, message) => notify(kind === "error" ? "error" : "move", kind, message)}
            />
          </Suspense>
          </div>
        )}
        {settingsPresence.mounted && library && (
          <div className="presence-contents" data-presence={settingsPresence.state} inert={settingsPresence.exiting || undefined}>
          <Suspense fallback={null}>
            <SettingsModal
              onSubscribe={canBrowseCreators ? handleCreatorAdd : undefined}
              toolTask={toolSource && toolSource.profileId === library.profileId ? {
                title: toolSource.title, back: returnToTasks,
                retry: async () => {
                  await api("/api/admin/creator-sync", {
                    method: "POST", headers: { "X-Raven-Admin": "1" },
                    body: JSON.stringify({ action: "resume", profileId: toolSource.profileId, id: toolSource.id }),
                  });
                  notifySyncActivityChanged();
                  returnToTasks();
                },
              } : undefined}
              shareFilter={shareFilter}
              initialSection={settingsInitialSection ?? (needsLibrary && library.role === "admin" ? "index" : "general")}
              syncProfileName={library.name}
              syncProfileId={canBrowseCreators ? library.profileId : undefined}
              thumbnailWidth={thumbnailWidth}
              thumbnailBackground={thumbnailBackground}
              onThumbnailWidthChange={onThumbnailWidthChange}
              onThumbnailBackgroundChange={onThumbnailBackgroundChange}
              thumbnailSamples={items}
              mediaAccess={mediaAccess}
              isAdmin={library.role === "admin"}
              theme={theme}
              colorMode={colorMode}
              onColorModeChange={setColorMode}
              themePreset={themePreset}
              onThemePresetChange={setThemePreset}
              uiScale={uiScale}
              onUiScaleChange={setUiScale}
              showSidebarCounts={showSidebarCounts}
              onShowSidebarCountsChange={setShowSidebarCounts}
              chromeHideMode={chromeHideMode}
              onChromeHideModeChange={handleChromeHideModeChange}
              sidebarDoubleClickAction={sidebarDoubleClickAction}
              onSidebarDoubleClickActionChange={setSidebarDoubleClickAction}
              controls={controls}
              onControlsChange={setControls}
              preview={previewPrefs}
              onPreviewChange={setPreviewPrefs}
              shortcutBindings={shortcutBindings}
              onShortcutBindingsChange={setShortcutBindings}
              notifications={notificationPrefs}
              onNotificationsChange={setNotificationPrefs}
              onLibraryChanged={handleSettingsLibraryChanged}
              onOpenWizard={
                library.role === "admin"
                  ? (next) => {
                      setSetupCenter(next);
                      setSettingsModalOpen(false);
                      setSetupWizardOpen(true);
                    }
                  : undefined
              }
              onSignedOut={resetSessionState}
              onClose={() => {
                setToolSource(undefined);
                setShareFilter(undefined);
                setSettingsInitialSection(null);
                setSettingsModalOpen(false);
              }}
            />
          </Suspense>
          </div>
        )}
        {wizardPresence.mounted && setupCenter && library?.role === "admin" && (
          <div className="presence-contents" data-presence={wizardPresence.state} inert={wizardPresence.exiting || undefined}>
          <Suspense fallback={null}>
            <FirstRunWizard
              initialData={setupCenter}
              onClose={() => setSetupWizardOpen(false)}
              onComplete={(next) => {
                setSetupCenter(next);
                setSetupWizardOpen(false);
              }}
              onOpenSection={(section) => {
                setSetupWizardOpen(false);
                setSettingsInitialSection(section);
                setSettingsModalOpen(true);
              }}
              onLibraryChanged={handleSettingsLibraryChanged}
            />
          </Suspense>
          </div>
        )}
        {classifyIds && library?.role === "admin" && (
          <Suspense fallback={null}>
            <QuickClassifyDialog
              key={library.profileId}
              profileId={library.profileId}
              folders={library.folders}
              itemCount={classifyIds.length}
              busy={isMoving}
              error={moveError}
              onCancel={() => {
                setClassifyIds(null);
                setMoveError(null);
              }}
              onConfirm={classify}
            />
          </Suspense>
        )}
        {moveDialog && (
          <Suspense fallback={null}>
            <MoveTargetDialog
              title={moveDialog.kind === "item" ? `移动 ${moveDialog.itemIds.length} 个文件` : "移动文件夹"}
              folders={library?.folders ?? []}
              drag={moveDialog}
              allowRoot={canMoveToRoot(moveDialog)}
              busy={isMoving}
              error={moveError}
              onCancel={() => {
                setMoveDialog(null);
                setMoveError(null);
              }}
              onConfirm={confirmMoveTarget}
            />
          </Suspense>
        )}
        {libraryAction && library?.role === "admin" && (
          <Suspense fallback={null}>
            <LibraryTransferDialog
              action={libraryAction}
              activeId={library.profileId}
              onClose={() => setLibraryAction(null)}
              onMerged={() => {
                firstPageCache.clear();
                void loadLibrary(true, true)
                  .then(() => loadPageRef.current(true, false, undefined, true))
                  .catch(() => setLoadError("合并已完成，请刷新画廊"));
              }}
            />
          </Suspense>
        )}
        {creatorEdit && library && creators.directory && (
          <Suspense fallback={null}>
            <CreatorEditor
              value={creatorEdit}
              directory={creators.directory}
              profileId={library.profileId}
              close={() => setCreatorEdit(undefined)}
              done={(target) => {
                setCreatorEdit(undefined);
                if (target) setCreatorSelection({ kind: "people", ids: [target] });
                refreshCreators();
              }}
            />
          </Suspense>
        )}
        {removalPresence.mounted && removalPresence.value && (() => {
          const activeRemoval = removalPresence.value;
          return (
          <div className="app-dialog-backdrop" data-presence={removalPresence.state} onClick={() => setRemoval(null)}>
            <section
              role="alertdialog"
              aria-modal="true"
              className="trash-confirm"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key === "Escape") setRemoval(null);
              }}
            >
              <h2>删除「{activeRemoval.name}」？</h2>
              <p>
                {activeRemoval.kind === "folder"
                  ? "仅删除当前分类及子文件夹会保留素材和其他归类。"
                  : "仅移除档案会保留作品。没有其他创作者的作品将归入未归属。"}
                选择连同素材删除时，共享素材也会移入回收站。
              </p>
              <footer>
                <button autoFocus onClick={() => setRemoval(null)}>
                  取消
                </button>
                <button onClick={() => void removeScope(false)}>
                  {activeRemoval.kind === "folder" ? "仅删除分类" : "仅移除档案"}
                </button>
                <button className="is-danger" onClick={() => void removeScope(true)}>
                  连同素材移入回收站…
                </button>
              </footer>
            </section>
          </div>
          );
        })()}
        {confirmDialog && library?.role === "admin" && (
          <Suspense fallback={null}>
            <TrashConfirmDialog
              key={library.profileId}
              confirmDialog={confirmDialog}
              profileId={library.profileId}
              trashCount={library.trashCount ?? items.length}
              restoreFocusRef={restoreFocusRef}
              onCancel={closeTrashDialog}
              onStarted={(job, deduplicated) => {
                if (libraryRef.current?.profileId !== library.profileId) return;
                closeTrashDialog();
                if(confirmDialog.kind==="trash"&&confirmDialog.afterSuccess&&job.jobId)
                  afterTrash.current={jobId:job.jobId,run:confirmDialog.afterSuccess};
                if(selected && confirmDialog.kind==="trash" && confirmDialog.ids.includes(selected.id)){
                  const next=items.slice((selectedIndex??0)+1).find(n=>!confirmDialog.ids.includes(n.id));
                  const removed=new Set(confirmDialog.ids);
                  const remaining=items.filter(n=>!removed.has(n.id));
                  setItems(remaining);
                  setSelectedIndex(next?remaining.indexOf(next):null);
                }
                setSelectedIds(new Set());
                setSelectionMode(false);
                applyTrashJobSnapshot(job, true);
                if (deduplicated) notify("trash", "success", "清空回收站任务已在后台运行中");
              }}
            />
          </Suspense>
        )}
        {comparison.receipt && toast?.kind !== "error" ? (
          <div className="app-toast is-success compare-receipt" role="status">
            <CheckCircle2 size={16} />
            <span>已将「{comparison.receipt.removed.name}」移入回收站</span>
            <button type="button" disabled={comparison.busy} onClick={comparison.undo}>撤销</button>
            <button type="button" aria-label="关闭提示" onClick={comparison.dismiss}><X size={15} /></button>
          </div>
        ) : toastPresence.mounted && toastPresence.value && (
          <div className={`app-toast is-${toastPresence.value.kind}`} data-presence={toastPresence.state} role={toastPresence.value.kind === "error" ? "alert" : "status"}>
            {toastPresence.value.kind === "success" ? (
              <CheckCircle2 size={16} aria-hidden="true" />
            ) : (
              <AlertTriangle size={16} aria-hidden="true" />
            )}
            <span>{toastPresence.value.message}</span>
            <button type="button" aria-label="关闭提示" onClick={() => setToast(null)}>
              <X size={15} />
            </button>
          </div>
        )}
      </div>
    </DesktopWindowFrame>
  );
}
