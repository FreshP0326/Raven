import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ChevronRight,
  Database,
  Minus,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Repeat2,
  RotateCw,
  Settings,
  X,
} from "lucide-react";
import { sites } from "../../server/subscription";
import type { CreatorActivity, SyncBarProgress } from "../../server/vault/index";
import { api } from "../api";
import {
  deriveStatusBarModel,
  describeCreatorSyncPhase,
  formatLastSyncTime,
  notifySyncActivityChanged,
} from "../sync-status";
import type { IndexStatus, LibrarySourceStatus, MediaAccess } from "../types";
import { CreatorAvatar } from "./CreatorAvatar";
import { Range } from "./SettingControls";
import { useGalleryZoom } from "../useGalleryZoom";
import "./status-bar.css";

const MIN_ZOOM = 40;
const MAX_ZOOM = 250;
const ZOOM_STEP = 10;
const DEFAULT_ZOOM = 100;

function dispatchZoom(next: number): void {
  const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next));
  window.dispatchEvent(new CustomEvent("gallery-zoom-change", { detail: clamped }));
}

function creatorInitial(name: string): string {
  return Array.from(name).find((c) => /[\p{L}\p{N}]/u.test(c)) ?? Array.from(name)[0] ?? "?";
}

interface StatusBarProps {
  profileId?: string;
  mediaAccess: MediaAccess | null;
  isAdmin: boolean;
  canBrowseCreators: boolean;
  activity: CreatorActivity | null;
  justFinished: boolean;
  index: IndexStatus | null;
  sourceState: LibrarySourceStatus["state"] | undefined;
  onOpenTasks: () => void;
  onOpenIndexSettings: () => void;
  onSelectCreator: (creatorId: string) => void;
  onActivityMutated: () => void;
  onNotifyError: (message: string) => void;
}

const StatusBarZoom = memo(function StatusBarZoom() {
  const galleryZoom = useGalleryZoom();
  return (
    <div className="sb-zoom">
      <button
        type="button"
        className="sb-zoom-step"
        disabled={galleryZoom <= MIN_ZOOM}
        aria-label="缩小缩略图"
        title="缩小缩略图"
        onClick={() => dispatchZoom(galleryZoom - ZOOM_STEP)}
      >
        <Minus size={12} aria-hidden="true" />
      </button>
      <Range
        className="gallery-zoom-range"
        aria-label="缩略图大小"
        title="缩略图大小"
        min={MIN_ZOOM}
        max={MAX_ZOOM}
        step={ZOOM_STEP}
        value={galleryZoom}
        onChange={(event) => dispatchZoom(Number(event.currentTarget.value))}
      />
      <button
        type="button"
        className="sb-zoom-step"
        disabled={galleryZoom >= MAX_ZOOM}
        aria-label="放大缩略图"
        title="放大缩略图"
        onClick={() => dispatchZoom(galleryZoom + ZOOM_STEP)}
      >
        <Plus size={12} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="sb-zoom-value"
        title="点击重置为默认缩放 (100%)"
        aria-label={`当前缩略图缩放 ${galleryZoom}%，点击重置为 100%`}
        onClick={() => dispatchZoom(DEFAULT_ZOOM)}
      >
        {galleryZoom}%
      </button>
    </div>
  );
});

export const StatusBar = memo(function StatusBar({
  profileId,
  mediaAccess,
  isAdmin,
  canBrowseCreators,
  activity,
  justFinished,
  index,
  sourceState,
  onOpenTasks,
  onOpenIndexSettings,
  onSelectCreator,
  onActivityMutated,
  onNotifyError,
}: StatusBarProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);

  const model = useMemo(
    () => deriveStatusBarModel({ activity, index, canBrowseCreators, justFinished }),
    [activity, index, canBrowseCreators, justFinished],
  );

  useEffect(() => {
    if (!popoverOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(event.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPopoverOpen(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [popoverOpen]);

  const creatorSync: SyncBarProgress | undefined = canBrowseCreators ? activity?.sync : undefined;
  const conversion = canBrowseCreators ? activity?.conversion : undefined;
  const queuedSync = canBrowseCreators ? (activity?.queuedSync ?? 0) : 0;
  const failedTotal = canBrowseCreators ? (activity?.failedTotal ?? 0) : 0;
  const indexActivity = model.indexActivity;
  const hasAnyPopoverContent = Boolean(creatorSync || queuedSync > 0 || conversion || indexActivity);

  const runningSlotCount =
    Number(Boolean(creatorSync?.running) || (!creatorSync && queuedSync > 0)) +
    Number(Boolean(conversion)) +
    Number(indexActivity?.tone === "running");

  const badgeInfo =
    runningSlotCount > 0
      ? { text: `${runningSlotCount} 进行中`, tone: "is-accent" }
      : creatorSync?.paused
        ? { text: "已暂停", tone: "is-warn" }
        : creatorSync?.failed || indexActivity?.tone === "failed"
          ? { text: "需处理", tone: "is-danger" }
          : { text: "状态概览", tone: "is-neutral" };

  const lastSyncAt = Math.max(index?.lastSyncAt ?? 0, activity?.updated ?? 0) || null;
  const healthDetailParts: string[] = [];
  if (sourceState === "online") {
    healthDetailParts.push("图库连接正常");
    if (index && index.expected > 0) {
      healthDetailParts.push(`已索引 ${index.indexed.toLocaleString()}/${index.expected.toLocaleString()} 项`);
    }
    if (lastSyncAt) {
      healthDetailParts.push(`上次同步 ${formatLastSyncTime(lastSyncAt)}`);
    }
  } else if (sourceState === "unconfigured") {
    healthDetailParts.push("未连接素材库");
  } else if (sourceState === "degraded") {
    healthDetailParts.push("素材库连接异常");
    if (index?.source.error) healthDetailParts.push(index.source.error);
  } else {
    healthDetailParts.push("正在连接…");
  }
  const healthTooltip = healthDetailParts.join(" · ");
  const healthText =
    sourceState === "online"
      ? "在线"
      : sourceState === "unconfigured"
        ? "未连接素材库"
        : sourceState === "degraded"
          ? "素材库连接异常"
          : "正在连接…";

  const isInteractive = model.hasPopover || canBrowseCreators || isAdmin;

  async function runSyncAction(action: "pause" | "resume" | "cancel") {
    if (!profileId || !creatorSync || actionBusy) return;
    if (action === "cancel" && creatorSync.taskId === undefined && !creatorSync.running) return;
    setActionBusy(true);
    try {
      const payload =
        action === "cancel"
          ? creatorSync.taskId !== undefined
            ? { id: creatorSync.taskId }
            : { creatorId: creatorSync.id }
          : creatorSync.taskId !== undefined
            ? { id: creatorSync.taskId, wholeBatch: true }
            : { creatorId: creatorSync.id };
      await api("/api/admin/creator-sync", {
        method: "POST",
        headers: { "x-raven-admin": "1" },
        body: JSON.stringify({ profileId, action, ...payload }),
      });
      onActivityMutated();
      notifySyncActivityChanged();
    } catch (error) {
      onNotifyError(error instanceof Error ? error.message : "同步操作失败");
    } finally {
      setActionBusy(false);
    }
  }

  const creatorPhase = creatorSync ? describeCreatorSyncPhase(creatorSync) : null;
  const creatorPercent =
    creatorSync && creatorSync.total
      ? Math.min(100, Math.floor((creatorSync.processed * 100) / creatorSync.total))
      : undefined;
  const creatorReused = creatorSync ? Math.max(0, creatorSync.processed - creatorSync.added - creatorSync.upgraded) : 0;
  const conversionPercent =
    conversion && conversion.hasTotal && conversion.total > 0
      ? Math.min(100, Math.floor((conversion.done * 100) / conversion.total))
      : undefined;

  const isActiveSync = model.tone !== "idle" && model.tone !== "done";
  const showInlineTrack = isActiveSync && (model.indeterminate || model.percent !== undefined);

  const capsuleTitle = (() => {
    if (creatorSync) {
      const prefix = creatorSync.paused ? "已暂停 " : creatorSync.failed ? "失败 " : "同步 ";
      const suffix =
        creatorSync.count > 1
          ? ` · 第 ${creatorSync.position}/${creatorSync.count} 位画师`
          : creatorSync.total !== undefined
            ? ` · ${creatorSync.processed}/${creatorSync.total}`
            : creatorSync.failed && creatorSync.failedCount > 0
              ? ` · ${creatorSync.failedCount} 项`
              : creatorSync.running
                ? " · 扫描中"
                : "";
      return (
        <span className="sb-sync-title">
          <span className="sb-sync-prefix">{prefix}</span>
          <span className="sb-sync-name" title={creatorSync.name}>{creatorSync.name}</span>
          {suffix && <span className="sb-sync-count">{suffix}</span>}
        </span>
      );
    }
    if (indexActivity) {
      return (
        <span className="sb-sync-title">
          <span className="sb-sync-prefix">{indexActivity.label}</span>
          {indexActivity.percent !== undefined && (
            <span className="sb-sync-count">{` · ${indexActivity.percent}%`}</span>
          )}
        </span>
      );
    }
    if (conversion) {
      return (
        <span className="sb-sync-title">
          <span className="sb-sync-prefix">图片转换</span>
          <span className="sb-sync-count">
            {conversion.hasTotal
              ? ` · ${conversion.done}/${conversion.total}`
              : ` · 剩余 ${conversion.running + conversion.queued}`}
          </span>
        </span>
      );
    }
    return (
      <span className="sb-sync-title">
        <span className="sb-sync-prefix">同步排队</span>
        <span className="sb-sync-count">{` · ${queuedSync} 位`}</span>
      </span>
    );
  })();

  const pillContent =
    model.tone === "idle" ? (
      <>
        <i className="sb-dot" aria-hidden="true" />
        <span className="sb-idle-text">已就绪</span>
      </>
    ) : model.tone === "done" ? (
      <>
        <i className="sb-dot" aria-hidden="true" />
        <span className="sb-idle-text">同步已完成</span>
      </>
    ) : (
      <>
        <i className="sb-dot" aria-hidden="true" />
        {capsuleTitle}
        {showInlineTrack && (
          <span
            className="sb-track"
            role="progressbar"
            aria-label={model.label}
            aria-valuenow={model.indeterminate ? undefined : model.percent}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span
              className={model.indeterminate ? "sb-fill is-indeterminate" : "sb-fill"}
              style={model.indeterminate ? undefined : { width: `${model.percent}%` }}
            />
          </span>
        )}
        {model.extraCount > 0 && <span className="sb-extra">+{model.extraCount}</span>}
      </>
    );

  const showMainBottom =
    creatorSync !== undefined &&
    (creatorSync.added > 0 ||
      creatorReused > 0 ||
      creatorSync.upgraded > 0 ||
      creatorSync.failedCount > 0 ||
      Boolean(creatorSync.next));

  const indexMetricText = indexActivity
    ? indexActivity.percent !== undefined && indexActivity.total !== undefined
      ? `${indexActivity.percent}%`
      : indexActivity.detail
    : "";
  const indexTooltip = indexActivity
    ? [
        indexActivity.detail,
        indexActivity.itemsPerSecond && indexActivity.itemsPerSecond > 0
          ? `${Math.round(indexActivity.itemsPerSecond)} 项/秒`
          : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  return (
    <div
      className={isActiveSync ? "poteto-statusbar has-active-sync" : "poteto-statusbar"}
      aria-label="同步与图库状态"
    >
      <div className="sb-left">
        <div className="sb-sync-anchor" ref={anchorRef}>
          {isInteractive ? (
            <button
              type="button"
              className={`sb-sync-pill is-${model.tone}${popoverOpen ? " is-open" : ""}`}
              aria-expanded={popoverOpen}
              aria-haspopup="dialog"
              title="点击查看实时任务详情"
              onClick={() => setPopoverOpen((open) => !open)}
            >
              {pillContent}
            </button>
          ) : (
            <span className={`sb-sync-pill is-static is-${model.tone}`}>
              {pillContent}
            </span>
          )}

          {model.tone === "idle" && model.failedBadgeCount > 0 && (
            <button
              type="button"
              className="sb-fail-pill"
              title="点击查看失败任务"
              onClick={onOpenTasks}
            >
              {model.failedBadgeCount} 失败
            </button>
          )}

          {canBrowseCreators && model.quickAction && (
            <button
              type="button"
              className="sb-quick-btn"
              disabled={actionBusy}
              title={
                model.quickAction === "pause"
                  ? "暂停同步"
                  : model.quickAction === "resume"
                    ? "恢复同步"
                    : "重试同步"
              }
              aria-label={
                model.quickAction === "pause"
                  ? "暂停同步"
                  : model.quickAction === "resume"
                    ? "恢复同步"
                    : "重试同步"
              }
              onClick={() => void runSyncAction(model.quickAction === "pause" ? "pause" : "resume")}
            >
              {model.quickAction === "pause" ? (
                <Pause size={12} aria-hidden="true" />
              ) : model.quickAction === "resume" ? (
                <Play size={12} aria-hidden="true" />
              ) : (
                <RotateCw size={12} aria-hidden="true" />
              )}
            </button>
          )}

          {popoverOpen && (
            <div className="sb-popover" role="dialog" aria-label="实时任务详情">
              <div className="sb-pop-head">
                <div className="sb-pop-head-title">
                  <strong>实时任务</strong>
                  <span className={`sb-pop-badge ${badgeInfo.tone}`}>{badgeInfo.text}</span>
                </div>
                <div className="sb-pop-head-actions">
                  {canBrowseCreators && (
                    <button
                      type="button"
                      className="sb-pop-link"
                      onClick={() => {
                        setPopoverOpen(false);
                        onOpenTasks();
                      }}
                    >
                      <span>同步记录</span>
                      <ChevronRight size={13} aria-hidden="true" />
                    </button>
                  )}
                  {isAdmin && (
                    <button
                      type="button"
                      className="sb-pop-icon-btn"
                      title="索引设置"
                      aria-label="索引设置"
                      onClick={() => {
                        setPopoverOpen(false);
                        onOpenIndexSettings();
                      }}
                    >
                      <Settings size={14} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>

              <div className="sb-pop-body">
                {!hasAnyPopoverContent && (
                  <div className="sb-idle-overview">
                    <div className="sb-idle-row">
                      <span className="sb-idle-state">
                        <i className="sb-dot is-online" aria-hidden="true" />
                        当前无进行中任务
                      </span>
                      <span className="sb-idle-time">上次同步：{formatLastSyncTime(lastSyncAt)}</span>
                    </div>
                    {canBrowseCreators && failedTotal > 0 ? (
                      <div className="sb-idle-alert">
                        <AlertCircle size={13} aria-hidden="true" />
                        <span>有 {failedTotal} 项失败任务</span>
                        <button
                          type="button"
                          className="sb-idle-alert-link"
                          onClick={() => {
                            setPopoverOpen(false);
                            onOpenTasks();
                          }}
                        >
                          <span>前往处理</span>
                          <ChevronRight size={12} aria-hidden="true" />
                        </button>
                      </div>
                    ) : index && index.expected > 0 ? (
                      <div className="sb-idle-note">
                        图库已索引 {index.indexed.toLocaleString()} / {index.expected.toLocaleString()} 项
                      </div>
                    ) : null}
                  </div>
                )}

                {creatorSync && creatorPhase && (
                  <section
                    className={`sb-main-card${creatorSync.paused ? " is-paused" : ""}${creatorSync.failed ? " is-failed" : ""}`}
                  >
                    <div className="sb-main-top">
                      {profileId ? (
                        <CreatorAvatar
                          id={creatorSync.id}
                          name={creatorSync.name}
                          profileId={profileId}
                          mediaAccess={mediaAccess}
                        />
                      ) : (
                        <span className="sc-avatar" aria-hidden="true">
                          {creatorInitial(creatorSync.name)}
                        </span>
                      )}
                      <button
                        type="button"
                        className="sb-pop-link-title"
                        title={creatorSync.name}
                        onClick={() => {
                          setPopoverOpen(false);
                          onSelectCreator(creatorSync.id);
                        }}
                      >
                        {creatorSync.name}
                      </button>
                      {creatorSync.provider && (
                        <span className="sb-site-chip">{sites[creatorSync.provider]}</span>
                      )}
                      {creatorSync.count > 1 && (
                        <span className="sb-chip is-accent">
                          第 {creatorSync.position} / {creatorSync.count} 位画师
                        </span>
                      )}
                      <div className="sb-card-ctrls">
                        <button
                          type="button"
                          className="sb-card-btn"
                          disabled={actionBusy}
                          title={creatorSync.failed ? "重试" : creatorSync.paused ? "恢复" : "暂停"}
                          aria-label={creatorSync.failed ? "重试同步" : creatorSync.paused ? "恢复同步" : "暂停同步"}
                          onClick={() =>
                            void runSyncAction(creatorSync.paused || creatorSync.failed ? "resume" : "pause")
                          }
                        >
                          {creatorSync.failed ? (
                            <RotateCw size={12} aria-hidden="true" />
                          ) : creatorSync.paused ? (
                            <Play size={12} aria-hidden="true" />
                          ) : (
                            <Pause size={12} aria-hidden="true" />
                          )}
                        </button>
                        {(creatorSync.taskId !== undefined || creatorSync.running) && (
                          <button
                            type="button"
                            className="sb-card-btn is-cancel"
                            disabled={actionBusy}
                            title="取消当前任务"
                            aria-label="取消当前任务"
                            onClick={() => void runSyncAction("cancel")}
                          >
                            <X size={13} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </div>

                    <div
                      className="sb-pop-track"
                      role="progressbar"
                      aria-label={`${creatorSync.name} 同步进度`}
                      aria-valuenow={creatorPercent}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <span
                        className={
                          creatorSync.total === undefined && !creatorSync.paused && !creatorSync.failed
                            ? "sb-pop-fill is-indeterminate"
                            : "sb-pop-fill"
                        }
                        style={
                          creatorSync.total === undefined
                            ? creatorSync.paused || creatorSync.failed
                              ? { width: "0%" }
                              : undefined
                            : { width: `${creatorPercent}%` }
                        }
                      />
                    </div>

                    <div className="sb-main-meta">
                      <span className="sb-main-numbers">
                        {creatorSync.total === undefined
                          ? `已发现 ${creatorSync.discovered} 张`
                          : `${creatorSync.processed} / ${creatorSync.total} 张 · ${creatorPercent}%`}
                      </span>
                      <span className="sb-main-action" title={creatorPhase.full}>
                        {creatorPhase.full}
                      </span>
                    </div>

                    {showMainBottom && (
                      <div className="sb-main-bottom">
                        <div className="sb-pop-tags">
                          {creatorSync.added > 0 && (
                            <span className="sb-chip is-accent">新增 {creatorSync.added}</span>
                          )}
                          {creatorReused > 0 && (
                            <span className="sb-chip is-reuse">复用 {creatorReused}</span>
                          )}
                          {creatorSync.upgraded > 0 && (
                            <span className="sb-chip is-upgrade">升级 {creatorSync.upgraded}</span>
                          )}
                          {creatorSync.failedCount > 0 && (
                            <span className="sb-chip is-danger">失败 {creatorSync.failedCount}</span>
                          )}
                        </div>
                        {creatorSync.next && (
                          <span className="sb-pop-next" title={creatorSync.next}>
                            下一位：{creatorSync.next}
                          </span>
                        )}
                      </div>
                    )}
                  </section>
                )}

                {!creatorSync && queuedSync > 0 && (
                  <div className="sb-sub-card">
                    <span className="sb-sub-name">
                      <RefreshCw size={13} aria-hidden="true" />
                      <span>同步排队</span>
                    </span>
                    <span className="sb-sub-track" aria-hidden="true">
                      <span className="sb-pop-fill is-indeterminate" />
                    </span>
                    <span className="sb-sub-meta">{queuedSync} 位画师</span>
                  </div>
                )}

                {conversion && (
                  <div
                    className="sb-sub-card"
                    title={conversion.currentTitle || undefined}
                  >
                    <span className="sb-sub-name">
                      <Repeat2 size={13} aria-hidden="true" />
                      <span>图片转换</span>
                    </span>
                    <span
                      className="sb-sub-track"
                      role="progressbar"
                      aria-label="图片转换进度"
                      aria-valuenow={conversionPercent}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <span
                        className={!conversion.hasTotal ? "sb-pop-fill is-indeterminate" : "sb-pop-fill"}
                        style={conversion.hasTotal ? { width: `${conversionPercent}%` } : undefined}
                      />
                    </span>
                    <span className="sb-sub-meta">
                      {conversion.hasTotal
                        ? `${conversion.done}/${conversion.total} · ${conversionPercent}%`
                        : `剩余 ${conversion.running + conversion.queued} 张`}
                    </span>
                  </div>
                )}

                {indexActivity && (
                  <div
                    className={`sb-sub-card${indexActivity.tone === "failed" ? " is-failed" : ""}`}
                    title={indexTooltip}
                  >
                    <span className="sb-sub-name">
                      {indexActivity.tone === "failed" ? (
                        <AlertCircle size={13} aria-hidden="true" />
                      ) : (
                        <Database size={13} aria-hidden="true" />
                      )}
                      <span>{indexActivity.label}</span>
                    </span>
                    {indexActivity.tone === "running" && (
                      <span
                        className="sb-sub-track"
                        role="progressbar"
                        aria-label={indexActivity.label}
                        aria-valuenow={indexActivity.indeterminate ? undefined : indexActivity.percent}
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <span
                          className={indexActivity.indeterminate ? "sb-pop-fill is-indeterminate" : "sb-pop-fill"}
                          style={indexActivity.indeterminate ? undefined : { width: `${indexActivity.percent ?? 0}%` }}
                        />
                      </span>
                    )}
                    <span className="sb-sub-meta">{indexMetricText}</span>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="sb-center">
        <span className={`status-health is-${sourceState ?? "connecting"}`} title={healthTooltip}>
          <i aria-hidden="true" />
          <span>{healthText}</span>
        </span>
      </div>

      <StatusBarZoom />
    </div>
  );
});
