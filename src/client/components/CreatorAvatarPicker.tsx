import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Check, RefreshCw, RotateCcw, SlidersHorizontal, Upload, UserRound } from "lucide-react";
import { avatarSites, type AvatarAccount, type AvatarSite } from "../../server/avatar-sites";
import type { CreatorDetail } from "../../server/vault/index";
import { api, uploadImportFile } from "../api";
import { creatorAvatarHashUrl, creatorAvatarUrl, mediaUrl } from "../media";
import type { ItemPage, MediaAccess } from "../types";

type Choice =
  | { mode: "site"; site: AvatarSite; account: string; hash: string; label: string }
  | { mode: "asset"; assetUid: string; name: string; modificationTime: number };

type Props = {
  profileId: string;
  creatorId: string;
  detail: CreatorDetail;
  access: MediaAccess | null;
  busy: boolean;
  onDetailChange: (next: CreatorDetail) => void;
  onSave: (payload: Record<string, unknown>) => void;
  onOpenSettings: () => void;
};

function labelForAccount(account: AvatarAccount | undefined, site: AvatarSite, fallback: string) {
  return account?.label ?? fallback ?? avatarSites[site];
}

export function CreatorAvatarPicker({
  profileId,
  creatorId,
  detail,
  access,
  busy,
  onDetailChange,
  onSave,
  onOpenSettings,
}: Props) {
  const [tab, setTab] = useState<"social" | "asset">(
    detail.avatarAccounts.length > 0 || detail.identities.some((i) => i.provider === "danbooru") || detail.avatarItems.length > 0
      ? "social"
      : "asset",
  );
  const [fetching, setFetching] = useState(false);
  const [retryingKey, setRetryingKey] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const uploadInput = useRef<HTMLInputElement>(null);
  const autoFetchedRef = useRef(false);

  const [cursor, setCursor] = useState<string | null>(null);
  const [page, setPage] = useState<ItemPage>();
  const [pageError, setPageError] = useState("");
  const [retryPage, setRetryPage] = useState(0);

  const accountByKey = useMemo(
    () => new Map(detail.avatarAccounts.map((acc) => [`${acc.site}:${acc.account}`, acc])),
    [detail.avatarAccounts],
  );
  const itemByKey = useMemo(
    () => new Map(detail.avatarItems.map((item) => [`${item.site}:${item.account}`, item])),
    [detail.avatarItems],
  );

  const initialChoice = useMemo<Choice | null>(() => {
    if (detail.avatar?.kind === "social") {
      const key = `${detail.avatar.site}:${detail.avatar.account}`;
      return {
        mode: "site",
        site: detail.avatar.site,
        account: detail.avatar.account,
        hash: detail.avatar.hash,
        label: labelForAccount(accountByKey.get(key), detail.avatar.site, detail.avatar.account),
      };
    }
    if (detail.avatar?.kind === "asset") {
      return {
        mode: "asset",
        assetUid: detail.avatar.id,
        name: detail.avatar.name,
        modificationTime: detail.avatar.modificationTime,
      };
    }
    return null;
  }, [detail.avatar, accountByKey]);

  const [choice, setChoice] = useState<Choice | null>(initialChoice);

  const hasDanbooru = detail.identities.some((i) => i.provider === "danbooru" && /^\d+$/.test(i.tag));
  const preferredSite = detail.avatarPolicy.order[0] ?? null;
  const activeKey =
    detail.avatar?.kind === "social" ? `${detail.avatar.site}:${detail.avatar.account}` : null;

  async function fetchAvatars(opts: { force?: boolean; site?: AvatarSite; account?: string } = {}) {
    if (fetching || retryingKey) return;
    const key = opts.site && opts.account ? `${opts.site}:${opts.account}` : null;
    if (key) setRetryingKey(key);
    else setFetching(true);
    setFetchError("");
    try {
      const updated = await api<CreatorDetail>("/api/admin/creators", {
        method: "POST",
        headers: { "x-raven-admin": "1" },
        body: JSON.stringify({
          profileId,
          action: "fetchAvatars",
          id: creatorId,
          force: opts.force === true,
          site: opts.site,
          account: opts.account,
        }),
      });
      onDetailChange(updated);
      if (opts.site && opts.account) {
        const hit = updated.avatarItems.find((item) => item.site === opts.site && item.account === opts.account && item.hash);
        if (hit && hit.hash) {
          const acc = updated.avatarAccounts.find((a) => a.site === hit.site && a.account === hit.account);
          setChoice({
            mode: "site",
            site: hit.site,
            account: hit.account,
            hash: hit.hash,
            label: labelForAccount(acc, hit.site, hit.account),
          });
        }
      }
    } catch (error) {
      setFetchError(error instanceof Error ? error.message : "获取头像失败");
    } finally {
      setFetching(false);
      setRetryingKey(null);
    }
  }

  useEffect(() => {
    if (autoFetchedRef.current) return;
    const missingAny =
      detail.avatarAccounts.some((acc) => !itemByKey.has(`${acc.site}:${acc.account}`)) ||
      (hasDanbooru && detail.avatarAccounts.length === 0);
    if (missingAny) {
      autoFetchedRef.current = true;
      void fetchAvatars({ force: false });
    }
    // Run once on drawer open for missing social avatars.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (tab !== "asset") return;
    const controller = new AbortController();
    const params = new URLSearchParams({ creators: creatorId, limit: "36", sort: "newest" });
    if (cursor) params.set("cursor", cursor);
    setPageError("");
    setPage(undefined);
    void api<ItemPage>("/api/items?" + params, { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setPage(data); })
      .catch((reason) => { if (!controller.signal.aborted) setPageError(String(reason)); });
    return () => controller.abort();
  }, [tab, creatorId, cursor, retryPage]);

  const images = page?.items.filter((item) => item.mediaType === "image" || item.mediaType === "animation");
  const mediaAccess = page?.mediaAccess ?? access;

  const cards = useMemo(() => {
    const merged: {
      key: string;
      site: AvatarSite;
      account: string;
      label: string;
      profileUrl: string;
      item: CreatorDetail["avatarItems"][number] | null;
    }[] = [];
    const seen = new Set<string>();
    for (const acc of detail.avatarAccounts) {
      const key = `${acc.site}:${acc.account}`;
      seen.add(key);
      merged.push({
        key,
        site: acc.site,
        account: acc.account,
        label: acc.label,
        profileUrl: acc.profileUrl,
        item: itemByKey.get(key) ?? null,
      });
    }
    for (const item of detail.avatarItems) {
      const key = `${item.site}:${item.account}`;
      if (seen.has(key)) continue;
      merged.push({
        key,
        site: item.site,
        account: item.account,
        label: item.account,
        profileUrl: item.profileUrl,
        item,
      });
    }
    return merged;
  }, [detail.avatarAccounts, detail.avatarItems, itemByKey]);

  const previewUrl = choice
    ? choice.mode === "site"
      ? creatorAvatarHashUrl(choice.hash, mediaAccess)
      : mediaUrl(choice.assetUid, choice.modificationTime, "thumbnail", mediaAccess)
    : detail.avatar
      ? creatorAvatarUrl(detail.avatar, mediaAccess)
      : null;

  const previewLabel = choice
    ? choice.mode === "site"
      ? `${avatarSites[choice.site]} · ${choice.label}`
      : choice.name === "自定义上传" ? "自定义上传" : "画师作品"
    : "尚未设置头像";

  const canApply = Boolean(
    choice &&
      (choice.mode === "site"
        ? !(detail.avatarSelection?.mode === "site" && detail.avatarSelection.site === choice.site && detail.avatarSelection.account === choice.account)
        : !(detail.avatarSelection?.mode === "asset" && detail.avatarSelection.assetUid === choice.assetUid)),
  );

  async function uploadAvatar(file: File | undefined) {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setUploadError("请选择图片文件");
      return;
    }
    if (file.size > 32 * 1024 * 1024) {
      setUploadError("图片不能超过 32 MB");
      return;
    }
    setUploading(true);
    setUploadError("");
    try {
      const result = await uploadImportFile("", file, file.name, () => undefined, undefined, { profileId, folderId: null });
      if (result.outcome !== "completed" || !result.itemId) {
        throw new Error(result.outcome === "failed" ? result.error : "图片尚未完成入库");
      }
      await api("/api/admin/creators", {
        method: "POST",
        headers: { "x-raven-admin": "1" },
        body: JSON.stringify({ profileId, action: "assign", id: creatorId, assetUids: [result.itemId] }),
      });
      setChoice({ mode: "asset", assetUid: result.itemId, name: "自定义上传", modificationTime: Date.now() });
      onSave({ mode: "asset", assetUid: result.itemId });
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : "头像上传失败");
    } finally {
      setUploading(false);
      if (uploadInput.current) uploadInput.current.value = "";
    }
  }

  return <div className="creator-picker avatar-picker">
    <div className="avatar-hero">
      <div className="avatar-hero-circle">
        {previewUrl ? <img alt="" src={previewUrl}/> : <UserRound size={30}/>}
      </div>
      <div className="avatar-hero-meta">
        <div className="creator-pick-name" title={previewLabel}>{previewLabel}</div>
        <span className="avatar-mode-pill">
          {choice?.mode === "asset" && choice.name === "自定义上传" ? "自定义上传" : detail.customAvatar ? "已手动指定" : detail.avatar?.kind === "social" ? "自动按优先级" : "作品兜底"}
        </span>
      </div>
      <input ref={uploadInput} className="avatar-upload-input" type="file" accept="image/*" aria-label="上传头像图片" onChange={event => void uploadAvatar(event.currentTarget.files?.[0])}/>
      <button type="button" className="avatar-upload-button" disabled={busy || uploading} onClick={() => uploadInput.current?.click()}>
        <Upload size={14}/>{uploading ? "正在上传" : "上传图片"}
      </button>
    </div>
    {uploadError && <p className="avatar-upload-error" role="alert">{uploadError}</p>}

    <div className="creator-drawer-row">
      <button
        type="button"
        className="profile-primary"
        disabled={busy || !choice || !canApply}
        onClick={() => {
          if (!choice) return;
          if (choice.mode === "site") onSave({ mode: "site", site: choice.site, account: choice.account });
          else onSave({ mode: "asset", assetUid: choice.assetUid });
        }}
      >
        <Check size={15}/>应用到主页
      </button>
      <button
        type="button"
        disabled={busy || !detail.customAvatar}
        onClick={() => onSave({ mode: "auto" })}
      >
        <RotateCcw size={14}/>恢复自动选择
      </button>
    </div>

    <div className="avatar-tabs" role="tablist" aria-label="头像来源类型">
      <button type="button" role="tab" aria-selected={tab === "social"} onClick={() => setTab("social")}>
        社交网站头像 <small>{cards.length}</small>
      </button>
      <button type="button" role="tab" aria-selected={tab === "asset"} onClick={() => setTab("asset")}>
        画师作品
      </button>
    </div>

    {tab === "social" && <div className="avatar-social-pane">
      <div className="avatar-social-bar">
        <small>{cards.length ? `已识别 ${cards.length} 个主页账号` : "暂未发现社交主页"}</small>
        <button
          type="button"
          disabled={fetching || Boolean(retryingKey) || (!cards.length && !hasDanbooru)}
          onClick={() => void fetchAvatars({ force: true })}
        >
          <RefreshCw size={14}/>
          {fetching ? "正在获取头像" : "刷新全部网站"}
        </button>
      </div>
      {fetchError && <p role="alert">{fetchError}</p>}
      {cards.length > 0 ? <div className="avatar-site-grid">
        {cards.map((card) => {
          const item = card.item;
          const isReady = item?.status === "ready" && Boolean(item.hash);
          const isSelected = choice?.mode === "site" && choice.site === card.site && choice.account === card.account;
          const isActive = activeKey === card.key;
          const isFirstPriority = preferredSite === card.site;
          const isBusyCard = fetching || retryingKey === card.key;

          return <article key={card.key} className={`avatar-site-card${isSelected ? " is-selected" : ""}`}>
            <button
              type="button"
              className="avatar-site-select"
              disabled={!isReady}
              aria-pressed={isSelected}
              onClick={() => {
                if (item?.hash) {
                  setChoice({
                    mode: "site",
                    site: card.site,
                    account: card.account,
                    hash: item.hash,
                    label: card.label,
                  });
                }
              }}
            >
              <div className="avatar-site-head">
                <span className="avatar-site-badge">{avatarSites[card.site]}</span>
                {isActive ? <span className="avatar-status-tag is-current">当前</span>
                  : isFirstPriority ? <span className="avatar-status-tag">首选</span> : null}
              </div>
              <div className="avatar-site-thumb">
                {isReady && item?.hash ? (
                  <img alt={card.label} src={creatorAvatarHashUrl(item.hash, access)}/>
                ) : isBusyCard ? (
                  <RefreshCw size={18}/>
                ) : (
                  <UserRound size={20}/>
                )}
              </div>
              <div className="avatar-site-label" title={card.label}>{card.label}</div>
              {!isReady && <small className="avatar-site-note">
                {isBusyCard ? "正在获取…" : item?.status === "missing" ? "未设置头像" : item?.status === "error" ? (item.error || "获取失败") : "等待获取"}
              </small>}
            </button>
            <div className="avatar-site-foot">
              <a href={card.profileUrl} target="_blank" rel="noopener noreferrer" title={card.profileUrl}>
                主页<ArrowUpRight size={12}/>
              </a>
              {(item?.status === "error" || item?.status === "missing" || !item) && (
                <button
                  type="button"
                  disabled={isBusyCard}
                  onClick={() => void fetchAvatars({ force: true, site: card.site, account: card.account })}
                >
                  重试
                </button>
              )}
            </div>
          </article>;
        })}
      </div> : (
        <div className="avatar-empty">
          <p>暂无可用的社交网站链接。绑定 Pixiv、X、FANBOX、Bluesky、Misskey、Pawoo 或 Tumblr 后即可拉取真实头像。</p>
          <div className="creator-drawer-row">
            {hasDanbooru && (
              <button type="button" disabled={fetching} onClick={() => void fetchAvatars({ force: true })}>
                <RefreshCw size={14}/>{fetching ? "正在查找主页" : "从 Danbooru 查找主页"}
              </button>
            )}
            <button type="button" onClick={onOpenSettings}>
              <SlidersHorizontal size={14}/>前往设置来源
            </button>
          </div>
        </div>
      )}
    </div>}

    {tab === "asset" && <>
      {pageError ? <p role="alert">{pageError} <button type="button" onClick={() => setRetryPage((n) => n + 1)}>重试</button></p>
        : !page ? <p>正在读取作品…</p>
        : !images?.length ? <p>本页没有可用的图片</p>
        : <div className="creator-image-grid">
          {images.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={choice?.mode === "asset" && choice.assetUid === item.id}
              onClick={() => setChoice({
                mode: "asset",
                assetUid: item.id,
                name: item.name,
                modificationTime: item.modificationTime,
              })}
              aria-label="选择这张作品"
            >
              <img alt={item.name} loading="lazy" src={mediaUrl(item.id, item.modificationTime, "thumbnail", mediaAccess)}/>
            </button>
          ))}
        </div>}
      <div className="creator-drawer-row">
        {cursor && <button type="button" onClick={() => setCursor(null)}>回到第一页</button>}
        {page?.nextCursor && <button type="button" onClick={() => setCursor(page.nextCursor)}>下一页</button>}
      </div>
    </>}
  </div>;
}
