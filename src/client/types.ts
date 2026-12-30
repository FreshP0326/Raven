import type { MediaType, PreviewCapability, PreviewRenderer } from "../server/media-types";
export type { PreviewCapability, MediaType } from "../server/media-types";

export interface GalleryItem {
  favorite?:boolean;
  work?: { id: string; pages: number };
  id: string;
  name: string;
  ext: string;
  size: number;
  width: number;
  height: number;
  aspectRatio: number;
  btime?: number;
  annotationCount?: number;
  modificationTime: number;
  palette: string | null;
  star: boolean;
  rating: number;
  mediaType: MediaType;
  previewCapability: PreviewCapability;
}

export interface ItemDetails extends GalleryItem {
  artists?: { id?:string; name: string; avatar: string | null; modified: number | null; avatarHash?: string | null }[];
  colors?: string[];
  sourceKeys?: string[];
  btime: number;
  mtime: number;
  isDeleted?: boolean;
  tags: string[];
  folders: string[];
  folderIds: string[];
  annotation: string;
  sourceUrl: string;
  provenance?: import("../server/source-provenance").SourceProvenance;
  importedAt?: number;
  star: boolean;
  rating: number;
  mediaType: MediaType;
  previewCapability: PreviewCapability;
}

export interface MediaAccess {
  token: string;
  expiresAt: number;
}

export type GallerySort = "newest" | "oldest" | "btime" | "published" | "name" | "size" | "rating" | "ext" | "random";

export type GallerySortOrder = "desc" | "asc";

export type ViewMode = "waterfall" | "adaptive" | "grid" | "list";

export type ShapeFilterKey =
  | "landscape"
  | "portrait"
  | "square"
  | "panoramic-landscape"
  | "panoramic-portrait"
  | "4:3"
  | "3:4"
  | "16:9"
  | "9:16"
  | "custom";

export type ActiveFilter =
  | { kind: "query"; label: string }
  | { kind: "color"; label: string }
  | { kind: "shape"; label: string; shape: ShapeFilterKey };

export type GalleryEmptyStateAction =
  | { kind: "library"; title: string; message: string; label?: string; onActivate?: () => void }
  | { kind: "clear-filters"; label: string; onActivate: () => void }
  | { kind: "parent-folder"; label: string; onActivate: () => void }
  | null;

export type ShapeCounts = Record<Exclude<ShapeFilterKey, "custom">, number>;

export interface ShapeCountsResponse {
  counts: ShapeCounts;
}

export interface Folder {
  id: string;
  name: string;
  path?: string;
  itemCount?: number;
  totalCount?: number;
  coverId?: string;
  coverItemId?: string;
  children?: Folder[];
}

export interface IndexStatus {
  phase: "idle" | "discovering" | "api-import" | "scanning" | "ready" | "degraded" | "error";
  indexed: number;
  expected: number;
  message: string;
  lastSyncAt: number | null;
  eagleConnected: boolean;
  source: LibrarySourceStatus;
  operation: "idle" | "startup" | "sync" | "folder-sync" | "verification" | "reconciliation" | "palette" | "backup" | "restore";
  operationStartedAt: number | null;
  processed: number;
  total: number;
  itemsPerSecond: number;
  palette: {
    state: "idle" | "building" | "ready" | "error";
    processed: number;
    total: number;
    itemsPerSecond: number;
    lastUpdatedAt: number | null;
    error: string | null;
  };
  metadata: {
    state: "idle" | "building" | "ready" | "error" | "interrupted";
    processed: number;
    total: number;
    itemsPerSecond: number;
    lastUpdatedAt: number | null;
    error: string | null;
  };
  verification: {
    state: "idle" | "running" | "ready" | "error" | "interrupted";
    checked: number;
    total: number;
    missingFiles: number;
    damagedThumbnails: number;
    itemsPerSecond: number;
    startedAt: number | null;
    lastRunAt: number | null;
    error: string | null;
  };
  reconciliation: {
    state: "idle" | "running" | "ready" | "error" | "interrupted";
    scannedDirectories: number;
    databaseItems: number;
    restoredItems: number;
    importedItems: number;
    deletedItems: number;
    invalidMetadata: number;
    startedAt: number | null;
    lastRunAt: number | null;
    error: string | null;
  };
  recovery: {
    state: "idle" | "retrying" | "recovered";
    attempts: number;
    retryAt: number | null;
    lastError: string | null;
  };
}

export interface LibrarySourceStatus {
  state: "online" | "degraded" | "unconfigured";
  profileId: string | null;
  filesystemAvailable: boolean;
  eagleApiAvailable: boolean;
  apiAccelerationActive: boolean;
  pathSource: "env-seed" | "viewer" | "eagle-settings" | "eagle-api" | null;
  lastSuccessfulReadAt: number | null;
  error: string | null;
}

export interface IndexBackup {
  fileName: string;
  size: number;
  createdAt: number;
  kind: "manual" | "safety";
}

export interface IndexAdminResponse {
  index: IndexStatus;
  database: {
    size: number;
    modifiedAt: number | null;
    backups: IndexBackup[];
  };
}

export interface HealthResponse {
  contentRevision?: string;
  itemCount?: number;
  trashCount?: number;
  ok: boolean;
  authenticated: boolean;
  role: "admin" | "guest" | "share" | null;
  access?: AccessInfo;
  eagleConnected: boolean;
  index: IndexStatus;
}

export interface AuthSessionSummary {
  id: string;
  role: "admin" | "guest" | "share";
  userAgent: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
}

export interface LibraryResponse {
  deferredCovers?: boolean;
  tagCount?: number;
  capabilities?: { batchUpdatePrevious?: boolean };
  engine: LibraryEngineKind;
  contentRevision: string;
  itemCount?: number;
  trashCount?: number;
  name: string;
  profileId: string;
  source: LibrarySourceStatus;
  folders: Folder[];
  index: IndexStatus;
  role: "admin" | "guest" | "share" | null;
  access?: AccessInfo;
  mediaAccess: MediaAccess | null;
}

export type LibraryEngineKind = "eagle" | "vault-v1";

export interface LibraryProfileSummary {
  id: string;
  name: string;
  engine: LibraryEngineKind;
  vaultId?: string | null;
  path: string | null;
  pathSource: LibrarySourceStatus["pathSource"];
  active: boolean;
  available: boolean;
  databaseSize: number;
  indexed: number | null;
  updatedAt: number;
}

export interface LibraryAdminResponse {
  activeProfileId: string;
  activeEngine: LibraryEngineKind;
  profiles: LibraryProfileSummary[];
  candidates: Array<{
    path: string;
    source: "eagle-settings" | "eagle-api";
    exists: boolean;
    identityMatch: "same" | "different" | "unknown";
  }>;
}

export interface VaultAdminHealthResponse {
  engine: LibraryEngineKind;
  mounted: boolean;
  mountError?: string | null;
  health: {
    lifecycleState: string;
    walState: string;
    protectionState: string;
    activeReaders: number;
    committedColorRev: number;
    colorWorkerAppliedRev: number;
    vaultId: string | null;
    vaultEpoch: number;
  } | null;
  stats?: { total: number; trash: number; blobs: number; contentRevision: string } | null;
  snapshots: Array<{
    id: string;
    kind: string;
    state: string;
    objectCount: number;
    createdAt: number;
  }>;
}

export interface VaultMigrationProgress {
  phase: "scanning" | "folders" | "migrating" | "optimizing" | "auditing" | "completed" | "cancelled" | "failed";
  transferMode?: "copy" | "hardlink";
  usedIndexFastPath?: boolean;
  discoveredFolders: number;
  discoveredTagGroups: number;
  discoveredItems: number;
  processedItems: number;
  importedItems: number;
  skippedAlreadyMigrated: number;
  deduplicatedItems: number;
  failedCount: number;
  bytesCopied: number;
  bytesDeduplicated: number;
  elapsedMs: number;
  itemsPerSecond: number;
  bytesPerSecond: number;
  etaSeconds: number | null;
  currentItemName: string;
}

export interface VaultMigrationPreview {
  sourceEagleDir: string;
  suggestedName: string;
  discoveredFolders: number;
  discoveredTagGroups: number;
  discoveredItems: number;
}

export interface VaultMigrationJobStatus {
  jobId: string | null;
  state: "idle" | "running" | "completed" | "cancelled" | "failed";
  sourceEagleDir: string | null;
  destVaultDir: string | null;
  name: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  progress: VaultMigrationProgress | null;
  failedSample: Array<{ id: string; error: string }>;
  registeredProfileId: string | null;
  error: string | null;
}

export interface AccessInfo {
  role: "admin" | "guest" | "share" | null;
  shareId?: string;
  shareName?: string;
  expiresAt?: number | null;
  allowOriginalDownload?: boolean;
}

export interface ShareTarget {
  kind: "folder" | "file" | "creator";
  id: string;
  name: string;
}

export interface ShareSummary {
  targetKind?: ShareTarget["kind"];
  id: string;
  name: string;
  rootFolderId: string;
  rootFolderPath: string | null;
  allowOriginalDownload: boolean;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastAccessedAt: number | null;
  accessCount: number;
  passwordProtected: boolean;
  status: "active" | "expired" | "revoked" | "missing-folder";
}

export interface ShareSecretResponse {
  share: ShareSummary;
  token: string;
  shareUrl: string;
}

export interface ItemPage {
  contentRevision?: string;
  items: GalleryItem[];
  nextCursor: string | null;
  mediaAccess: MediaAccess | null;
}

export interface BootstrapResponse {
  health: HealthResponse;
  library: LibraryResponse;
  page: ItemPage;
}

export interface SearchSuggestionResponse {
  replace: { start: number; end: number };
  suggestions: Array<{
    kind: "field" | "value" | "operator";
    label: string;
    insertText: string;
    count: number | null;
  }>;
}

export type PreviewJobState = "idle" | "queued" | "rendering" | "ready" | "fallback" | "failed" | "busy";

export interface PreviewJobStatus {
  state: PreviewJobState;
  renderer: "native" | PreviewRenderer | "thumbnail-fallback";
  previewUrl: string | null;
  fallbackUrl: string;
  message: string | null;
  pollAfterMs: number | null;
}

export interface ThumbnailJobStatus {
  state: "idle" | "pending" | "ready" | "failed";
  pollAfterMs: number | null;
  message: string | null;
}

export interface TagSummary {
  tag: string;
  count: number;
}

export type TagGroupColor = "red" | "orange" | "yellow" | "green" | "aqua" | "blue" | "purple" | "pink";

export interface TagGroup {
  id: string;
  name: string;
  tags: string[];
  color?: string;
}

export interface TagsOverviewResponse {
  tags: TagSummary[];
  groups: TagGroup[];
  totalTaggedItems: number;
  totalUntaggedItems: number;
}

export interface BatchMetadataUpdatePrevious {
  rating: number;
  star: boolean;
  tags: string[];
  annotation?: string;
  sourceUrl?: string;
}

export interface BatchMetadataUpdateItem {
  id: string;
  tags: string[];
  annotation: string;
  sourceUrl: string;
  provenance?: import("../server/source-provenance").SourceProvenance;
  importedAt?: number;
  rating: number;
  star: boolean;
  modificationTime: number;
  previous?: BatchMetadataUpdatePrevious;
}

export interface BatchMetadataUpdateResponse {
  skipped?: number;
  ok: boolean;
  partial?: boolean;
  error?: string;
  updated: number;
  failed?: number;
  items: BatchMetadataUpdateItem[];
}

export interface TagMutationResponse {
  ok: boolean;
  partial?: boolean;
  error?: string;
  updated: number;
  failed?: number;
  tagGroupsSynced?: boolean;
}

export interface RegionAnnotation {
  id: string;
  itemId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  note: string;
  color: string;
  createdAt: number;
  updatedAt: number;
}

export interface TimelineBookmark {
  id: string;
  itemId: string;
  timeSec: number;
  frameIndex: number | null;
  note: string;
  color: string;
  createdAt: number;
  updatedAt: number;
}

export interface ServerPortConfigResponse {
  activePort: number;
  configuredPort: number;
  host: string;
  publicUrl: string;
  restartRequired: boolean;
  minPort: number;
  maxPort: number;
  canAutoRestart: boolean;
}
