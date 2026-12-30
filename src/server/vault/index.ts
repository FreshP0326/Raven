/**
 * Public entrypoint for the Vault-V1 storage subsystem.
 * All code outside `src/server/vault/` MUST import exclusively from this barrel (enforced by static isolation tests).
 */

export {
  InsufficientStorageError,
  MissingImportFolderError,
  VaultApplicationService,
  VaultUnavailableError,
  VaultValidationError,
  createVaultDirectory,
  enforceNode24Runtime,
  probeVaultMetadata,
  type AssetMutationCommand,
  type FolderMutationCommand,
  type GcDrainProgress,
  type GcDrainReport,
  type LeasedMediaStream,
  type MediaAccessRequest,
  type SafeEjectResult,
  type TagMutationCommand,
  type VaultEmptyTrashProgress,
  type VaultHealthSnapshot,
  type VaultMountInfo,
  type VaultProbeMetadata,
  type VaultServiceOptions,
  type WorkspaceMutationCommand,
} from "./vault-application-service.js";

export {
  clampAccuracy,
  deltaE2000,
  deltaE76,
  evaluateColorMatch,
  evaluateGrayscaleMatch,
  isGrayscalePalette,
  materializePalette,
  normalizePalettes,
  packRgb,
  rgbToLab,
  unpackRgb,
  type CompactColorRecord,
  type LabTuple,
  type MaterializedPalette,
  type RgbTuple,
  type VaultPaletteEntry,
} from "./color-core.js";

export type {
  VaultAssetSummary,
  VaultCatalogEntry,
  VaultCatalogPageQuery,
  VaultPage,
  VaultSearchQuery,
} from "./internal/read-pool.js";
export type { SnapshotKind, SnapshotRecord, ExternalBackupResult } from "./internal/protection-catalog.js";
export type { ShareTargetKind } from "./internal/media-access.js";
export type { EpochStorePort, RestoreResult, VaultLifecycleState } from "./internal/recovery-coordinator.js";
export type { AuditReport } from "./internal/audit-service.js";
export type {
  CreatorSyncBatchEntry,
  CreatorSyncBatchResult,
  GcRunReport,
  ImportAssetInput,
  ImportAssetOutput,
  PreparedSyncObject,
} from "./internal/object-store.js";
export type { WalBackpressureState } from "./internal/writer-gateway.js";
export { RecoveryCoordinator, VaultEpochRollbackError } from "./internal/recovery-coordinator.js";
export { VaultOwnerLock, VaultOwnerLockError } from "./internal/owner-lock.js";
export { getPlatformDurabilityCapabilities } from "./internal/portability-fs.js";
export {
  migrateEagleToVault,
  type MigrationOptions,
  type MigrationPhase,
  type MigrationProgress,
  type MigrationReport,
  type MigrationTransferMode,
} from "./cli/eagle-to-vault.js";
export { readVaultTransfer } from "./transfer-reader.js";

// Creator API contracts and validation. Database operations stay behind VaultApplicationService.
export { CreatorInputError, NoDownloadSite, isRecord, validateGalleryUrl, type CreatorPreview } from "./internal/creators.js";
export { conversionOptions, type CreatorTask, type TaskState } from "./internal/creator-tasks.js";
export { parseFollowing, type Candidate } from "./internal/creator-discovery.js";
export { syncSummary, type SyncPlan, type ZeroUpdateSyncItem } from "./internal/creator-sync.js";
export { imageVersion, sameImage, type ImageVersion } from "./internal/creator-images.js";
export { effectiveSyncProvider } from "./internal/creator-tasks.js";
export type { Probe, Finding } from "./internal/creator-maintenance.js";
export type CreatorDetail = ReturnType<typeof import("./internal/creators.js").creatorDetail>;
export type CreatorDirectory = ReturnType<typeof import("./internal/creators.js").listCreators>;
export type { CreatorSortStats } from "./internal/creators.js";
export type CreatorMaintenanceView = ReturnType<typeof import("./internal/creator-maintenance.js").maintenanceView>;
export type SyncSettings = ReturnType<typeof import("./internal/sync-settings.js").syncSettings>;
export type CreatorReviews = ReturnType<typeof import("./internal/creator-review.js").reviewInbox>;
export type { LiveSync, CreatorActivity, SyncBarProgress, ConversionBarProgress } from "./internal/creator-tasks.js";
export type CreatorTaskList = ReturnType<typeof import("./internal/creator-tasks.js").taskList>;
export type CreatorDiscovery = ReturnType<typeof import("./internal/creator-discovery.js").inspectCreators>;
export type CreatorSyncSummary = ReturnType<typeof import("./internal/creator-sync.js").syncSummary>;
export type { AvatarAccount, AvatarPolicy, AvatarSite, CreatorAvatarRef } from "../avatar-sites.js";

export { scanKey, type ScanState } from "./internal/creator-scan.js";

export type { ShareTargetKind } from "./internal/media-access.js";
