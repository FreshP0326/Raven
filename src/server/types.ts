/** Bump when persisted pHash bits no longer describe the current hash function. */
export const PHASH_ALGO_VERSION = 3;

export interface EagleItem {
  id: string;
  name: string;
  ext: string;
  size?: number;
  btime?: number;
  mtime?: number;
  tags?: string[];
  folders?: string[];
  isDeleted?: boolean;
  url?: string;
  provenance?: import("./source-provenance.js").SourceProvenance;
  annotation?: string;
  modificationTime?: number;
  height?: number;
  width?: number;
  lastModified?: number;
  palettes?: EaglePalette[];
  star?: boolean | number;
  hasThumbnail?: boolean;
  thumbnailPath?: string | null;
  originalPath?: string | null;
}

export interface EaglePalette {
  color: [number, number, number];
  ratio: number;
  marked?: boolean;
}

export interface EagleFolder {
  id: string;
  name: string;
  description?: string;
  children?: EagleFolder[];
  modificationTime?: number;
  tags?: string[];
  path?: string;
  itemCount?: number;
  totalCount?: number;
  coverId?: string;
  coverItemId?: string;
}

export interface EagleTagGroup {
  id: string;
  name: string;
  tags: string[];
  color?: string;
}

export interface LibraryMetadata {
  folders: EagleFolder[];
  tagsGroups?: EagleTagGroup[];
  modificationTime?: number;
  applicationVersion?: string;
  [key: string]: unknown;
}

export interface StoredItem {
  id: string;
  name: string;
  ext: string;
  size: number;
  width: number;
  height: number;
  aspectRatio: number;
  btime: number;
  mtime: number;
  modificationTime: number;
  isDeleted: boolean;
  tags: string[];
  folders: string[];
  annotation: string;
  sourceUrl: string;
  provenance?: import("./source-provenance.js").SourceProvenance;
  palette: string | null;
  thumbnailPath: string | null;
  originalPath: string | null;
  star: boolean;
  rating: number;
  sourceDomain: string;
  mediaType: import("./media-types.js").MediaType;
  hasThumbnail: boolean;
  previewCapability: import("./media-types.js").PreviewCapability;
}

export interface GalleryStoredItem {
  favorite?:boolean;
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
  mediaType: import("./media-types.js").MediaType;
  previewCapability: import("./media-types.js").PreviewCapability;
}

export interface SimilaritySourceItem {
  id: string;
  name: string;
  ext: string;
  size: number;
  width: number;
  height: number;
  modificationTime: number;
  rating: number;
  isDeleted: boolean;
  thumbnailPath: string | null;
  contentHash?: string;
}

export interface SimilarityArtistFolder {
  id: string;
  name: string;
  path: string;
}

export interface SimilarityCachedPhash {
  failed?: boolean;
  itemId: string;
  modificationTime: number;
  thumbnailPath: string;
  hashHi: number;
  hashLo: number;
  contentHash?: string;
}

export interface MediaStoredItem {
  id: string;
  name: string;
  ext: string;
  width: number;
  height: number;
  mtime: number;
  modificationTime: number;
  thumbnailPath: string | null;
  originalPath: string | null;
  size: number;
  mediaType: import("./media-types.js").MediaType;
  previewCapability: import("./media-types.js").PreviewCapability;
}

export type IndexPhase = "idle" | "discovering" | "api-import" | "scanning" | "ready" | "degraded" | "error";
export type IndexOperation = "idle" | "startup" | "sync" | "folder-sync" | "verification" | "reconciliation" | "palette" | "backup" | "restore";

export interface MetadataIndexStatus {
  state: "idle" | "building" | "ready" | "error" | "interrupted";
  processed: number;
  total: number;
  itemsPerSecond: number;
  lastUpdatedAt: number | null;
  error: string | null;
}

export interface PaletteIndexStatus {
  state: "idle" | "building" | "ready" | "error";
  processed: number;
  total: number;
  itemsPerSecond: number;
  lastUpdatedAt: number | null;
  error: string | null;
}

export interface VerificationStatus {
  state: "idle" | "running" | "ready" | "error" | "interrupted";
  checked: number;
  total: number;
  missingFiles: number;
  damagedThumbnails: number;
  itemsPerSecond: number;
  startedAt: number | null;
  lastRunAt: number | null;
  error: string | null;
}

export interface RecoveryStatus {
  state: "idle" | "retrying" | "recovered";
  attempts: number;
  retryAt: number | null;
  lastError: string | null;
}

export interface ReconciliationStatus {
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
}

export interface IndexStatus {
  phase: IndexPhase;
  indexed: number;
  expected: number;
  message: string;
  lastSyncAt: number | null;
  eagleConnected: boolean;
  source: {
    state: "online" | "degraded" | "unconfigured";
    profileId: string | null;
    filesystemAvailable: boolean;
    eagleApiAvailable: boolean;
    apiAccelerationActive: boolean;
    pathSource: "env-seed" | "viewer" | "eagle-settings" | "eagle-api" | null;
    lastSuccessfulReadAt: number | null;
    error: string | null;
  };
  operation: IndexOperation;
  operationStartedAt: number | null;
  processed: number;
  total: number;
  itemsPerSecond: number;
  palette: PaletteIndexStatus;
  metadata: MetadataIndexStatus;
  verification: VerificationStatus;
  reconciliation: ReconciliationStatus;
  recovery: RecoveryStatus;
}

export interface StoredRegionAnnotation {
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

export interface StoredTimelineBookmark {
  id: string;
  itemId: string;
  timeSec: number;
  frameIndex: number | null;
  note: string;
  color: string;
  createdAt: number;
  updatedAt: number;
}
