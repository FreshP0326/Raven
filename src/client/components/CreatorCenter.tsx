import { SourceDiagnostics, checkTime, type Diagnostics, type CheckProgress } from "./SourceDiagnostics";
import { CreatorInbox } from "./CreatorInbox";
import { isUnsupportedSyncUrl, parseCreatorHomepageUrl, sites, UNSUPPORTED_SYNC_MESSAGE } from "../../server/subscription";
import type { CreatorReviews } from "../../server/vault/index";
import "./subscriptions.css";
import type { CreatorDirectory, CreatorTaskList, CreatorDiscovery } from "../../server/vault/index";
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowLeft, Ellipsis, Info, Link2, Plus, RefreshCw, Search, X } from "lucide-react";
import { CreatorMaintenance } from "./CreatorMaintenance";
import { useCreatorPreview } from "./CreatorPreview";
import { api } from "../api";
import { notifySyncActivityChanged } from "../sync-status";
import "./quick-classify.css";
import "./creator-center.css";
import { CreatorTaskLog, LogFilters, type LogScope } from "./CreatorTaskLog";
import { creatorSummary, rememberCreatorDirectory } from "./creator-summary";
import { creatorAvatarKey, creatorAvatarUrl } from "../media";
import type { MediaAccess } from "../types";

function newBatchId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2,"0")).join("");
}

const headings = {
  tasks: "同步记录",
  discovery: "添加画师",
  convert: "图片转换",
  review: "待审核",
  subscriptions: "我的订阅",
};
type Tab = keyof typeof headings;
type Props = {
  mediaAccess: MediaAccess | null;
  reviewCount: number;
  taskUpdated: number;
  initial: Tab;
  section: "import" | "maintenance";
  profileId: string;
  selected: string[];
  assets: string[];

  onTools:(id:number,title:string)=>void;
  onNetwork:()=>void;
  onReviewCount: (count: number) => void;
  onClose: () => void;
  onChanged: () => void;
  onSelect: (id: string) => void;
};
type Tasks = CreatorTaskList & { active?: string };
type Discovery = CreatorDiscovery;
function relativeTime(value?: string | null) {
  if (!value) return "";
  const minutes = Math.floor((Date.now() - Date.parse(value)) / 60000);
  if (!Number.isFinite(minutes)) return "";
  return minutes < 1
    ? "刚刚同步"
    : minutes < 60
      ? minutes + " 分钟前同步"
      : minutes < 1440
        ? Math.floor(minutes / 60) + " 小时前同步"
        : Math.floor(minutes / 1440) + " 天前同步";
}

export function CreatorCenter({
  initial,
  mediaAccess,
  reviewCount,
  taskUpdated,
  section: initialSection,
  profileId,
  selected,
  assets,
  onClose,
  onChanged,
  onSelect,
  onReviewCount,onNetwork,onTools,
}: Props) {
  const { hover, strip } = useCreatorPreview();
  const [directory, setDirectory] = useState<CreatorDirectory>();
  const creators = useMemo(() => directory?.creators ?? [], [directory]);
  const topics = useMemo(() => new Set(creators.filter((c) => c.topic).map((c) => c.id)), [creators]);
  const namesMap = useMemo(() => new Map(creators.map((c) => [c.id, c.name])), [creators]);
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<Tab>(
    initial === "discovery" && initialSection === "import" ? "subscriptions" : initial,
  );
  const converting = tab === "convert";
  const [adding, setAdding] = useState(initial === "discovery" && initialSection === "import");
  const [found, setFound] = useState<string[]>();
  const [checked, setChecked] = useState<string[]>([]);
  const [advanced, setAdvanced] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  const outside = useRef(false);
  useEffect(() => {
    body.current?.scrollTo(0, 0);
    if (adding && tab === "subscriptions") input.current?.focus({ preventScroll: true });
  }, [adding, tab]);
  const [section, setSection] = useState(initialSection);
  const [diagnosing,setDiagnosing]=useState(false);
  const [showConfirmed,setShowConfirmed]=useState(false);
  const [health,setHealth]=useState<Diagnostics>();
  const [healthRefresh,setHealthRefresh]=useState(0);
  const [logUpdated,setLogUpdated]=useState(Date.now);
  const [progress,setProgress]=useState<CheckProgress>();
  const [reviews, setReviews] = useState<CreatorReviews>();
  const [logScope,setLogScope] = useState<LogScope>("全部");
  const [logFilter,setLogFilter] = useState("");
  const [tasks, setTasks] = useState<Tasks>();
  const [discovery, setDiscovery] = useState<Discovery>();
  const [filter, setFilter] = useState("");
  const deferredFilter = useDeferredValue(filter);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const subListRef = useRef<HTMLDivElement>(null);
  const [subScrollMargin, setSubScrollMargin] = useState(0);
  const [lookup, setLookup] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [ignored, setIgnored] = useState(false);
  const batchAbort = useRef<AbortController | null>(null);
  useEffect(() => () => batchAbort.current?.abort(), []);
  const [batchLinks, setBatchLinks] = useState("");
  const [userId, setUserId] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [batch, setBatch] = useState(selected.length ? "selected" : "subscriptions");
  const [full, setFull] = useState(false);
  const [replace, setReplace] = useState(false);
  const [limit, setLimit] = useState(80);
  useEffect(() => {
    if (converting) return;
    const controller = new AbortController();
    void api<CreatorDirectory>("/api/admin/creators?profileId=" + encodeURIComponent(profileId), {
      signal: controller.signal,
    })
      .then((data) => {
        rememberCreatorDirectory(profileId, data);
        setDirectory(data);
      })
      .catch((error) => {
        if (!controller.signal.aborted) setMessage(String(error));
      });
    return () => controller.abort();
  }, [profileId, refresh, converting]);
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const hadPending = useRef(false);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const scheduled = useMemo(
    () => creators.filter((c) => c.subscribed && c.hours && !c.review && c.due),
    [creators],
  );
  const nextDue = useMemo(
    () => scheduled.reduce((time, c) => Math.min(time, c.due ?? Infinity), Infinity),
    [scheduled],
  );
  const manual = useMemo(
    () => creators.filter((c) => c.subscribed && !c.hours && c.provider).map((c) => c.id),
    [creators],
  );
  const unsubscribed = useMemo(
    () => creators.filter((c) => !c.topic && !c.subscribed && c.provider).map((c) => c.id),
    [creators],
  );
  const targets = useMemo(
    () => creators
      .filter(
        (c) =>
          c.provider &&
          (batch === "selected"
            ? selectedSet.has(c.id)
            : batch === "subscriptions"
              ? c.subscribed
              : c.groups.includes(batch)),
      )
      .map((c) => c.id),
    [batch, creators, selectedSet],
  );
  const post = <T,>(
    action: string,
    payload: Record<string, unknown> = {},
    endpoint = "creator-sync",
    signal?: AbortSignal,
  ) =>
    api<T>("/api/admin/" + endpoint, {
      method: "POST",
      signal,
      headers: { "x-raven-admin": "1" },
      body: JSON.stringify({ action, profileId, ...payload }),
    });
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    input.current?.focus({ preventScroll: true });
    return () => element.close();
  }, []);
  useEffect(() => {
    let stale = false;
    async function load() {
      try {
        if (tab === "review") {
          const result = await api<CreatorReviews>("/api/admin/creator-sync", {
            method: "POST",
            headers: { "x-raven-admin": "1" },
            body: JSON.stringify({ profileId, action: "inbox" }),
          });
          if (!stale) {
            setReviews(result);
            setHealth(result);
            onReviewCount(result.works.length + result.changes.length + result.failures.length);
          }
        } else if (tab === "discovery") {
          const data = await api<Discovery>("/api/admin/creator-sync", {
            method: "POST",
            headers: { "x-raven-admin": "1" },
            body: JSON.stringify({ profileId, action: "discovery" }),
          });
          if (!stale) setDiscovery(data);
        }
      } catch (error) {
        if (!stale) setMessage(String(error));
      }
    }
    void load();
    return () => {
      stale = true;
    };
  }, [tab, profileId, refresh, onReviewCount]);

  useEffect(()=>{
    if(tab!=="tasks" || !diagnosing) return;
    const controller=new AbortController();
    void api<Diagnostics>("/api/admin/creator-sync",{
      method:"POST",headers:{"x-raven-admin":"1"},signal:controller.signal,
      body:JSON.stringify({profileId,action:"sourceDiagnostics"}),
    }).then(value=>{if(!controller.signal.aborted) setHealth(value);})
      .catch(error=>{if(!controller.signal.aborted) setMessage(String(error));});
    return ()=>controller.abort();
  },[tab,diagnosing,profileId,healthRefresh,refresh]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    let pending = false;
    async function poll() {
      if (document.hidden) return;
      try {
        const value = await api<Tasks>("/api/admin/creator-sync", {
          method: "POST",
          headers: { "x-raven-admin": "1" },
          signal: controller.signal,
          body: JSON.stringify({ profileId, action: "tasks" }),
        });
        if (controller.signal.aborted) return;
        setTasks(value);
        setLogUpdated(Date.now());
        pending = !!value.active || value.tasks.some((t) => t.state === "running" || t.state === "queued");
        if (hadPending.current && !pending) {
          changed.current();
          setRefresh((v) => v + 1);
        }
        hadPending.current = pending;
        if (pending || tab === "tasks") timer = window.setTimeout(poll, tab === "tasks" && pending ? 1000 : 5000);
      } catch (error) {
        if (!controller.signal.aborted) {
          setMessage(String(error));
          if (tab === "tasks") timer = window.setTimeout(poll, 5000);
        }
      }
    }
    const onVisibility = () => {
      if (document.hidden) {
        window.clearTimeout(timer);
        timer = undefined;
      } else if (pending || tab === "tasks") {
        void poll();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [profileId, refresh, tab, taskUpdated]);

  async function decide(plans: CreatorReviews["works"], skip: boolean) {
    const count = plans.reduce((n, p) => n + p.posts.length, 0);
    if (
      !window.confirm(
        skip
          ? "永久跳过全部 " + count + " 张作品？以后同步也不会再收录。"
          : "将全部 " + count + " 张作品加入下载队列？包括手动取消勾选的作品。",
      )
    )
      return;
    setBusy(true);
    let done = 0;
    try {
      const batch = newBatchId();
      const entries = plans.map(({ id, planId, posts }) => ({
        id,
        planId,
        accepted: skip ? [] : posts.map((p) => p.key),
      }));
      for (let i = 0; i < entries.length; i += 200) {
        const chunk = entries.slice(i, i + 200);
        await post("reviewWorksBatch", { batch, items: chunk }, "creators");
        done += chunk.length;
      }
      if (!skip) hadPending.current = true;
      notifySyncActivityChanged();
      setMessage(skip ? "已永久跳过 " + count + " 张作品" : "已加入下载队列 · " + count + " 张作品");
    } catch (error) {
      setMessage("已处理 " + done + " / " + plans.length + " 组，剩余未处理。" + String(error));
    } finally {
      setBusy(false);
      changed.current();
      setRefresh((v) => v + 1);
    }
  }
  async function recheck(site:string) {
    if(!health || busy || batchAbort.current) return;
    const items=site==="legacy"?health.legacy:health.diagnostics.find(g=>g.site===site)?.items;
    if(!items?.length) return;
    const abort=new AbortController();
    batchAbort.current=abort;
    setBusy(true);
    setMessage("");
    let done=0;
    let recovered=0;
    let cursor=0;
    try {
      setProgress({site,done,total:items.length});
      const workers = Math.min(4, items.length);
      let firstError: unknown = null;
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (!abort.signal.aborted && firstError === null) {
            const index = cursor++;
            if (index >= items.length) return;
            const { id, provider, tag } = items[index];
            try {
              const result = await post<{ state?: string }>("recheckSource", { id, provider, tag }, "creator-sync", abort.signal);
              if (result.state === "ok") recovered++;
              setProgress({ site, done: ++done, total: items.length });
              if (done % 10 === 0) setHealthRefresh((v) => v + 1);
            } catch (error) {
              if (!abort.signal.aborted && firstError === null) {
                firstError = error;
                abort.abort();
              }
            }
          }
        }),
      );
      if (firstError !== null) throw firstError;
      setMessage("已复查 "+done+" 个来源，"+recovered+" 个恢复正常");
    } catch(error) {
      if(!abort.signal.aborted) setMessage("已复查 "+done+" 个来源，"+String(error));
    } finally {
      setHealthRefresh(v=>v+1);
      notifySyncActivityChanged();
      setProgress(undefined);
      setBusy(false);
      batchAbort.current=null;
    }
  }

  async function run(action: string, payload: Record<string, unknown> = {}) {
    setBusy(true);
    setMessage("");
    try {
      if (action === "scheduleSubscriptions" || action === "subscribeCreators") {
        const ids = action === "subscribeCreators" ? unsubscribed : manual;
        try {
          for (let i = 0; i < ids.length; i += 500) await post(action, { ids: ids.slice(i, i + 500) }, "creators");
        } finally {
          changed.current();
          setRefresh((v) => v + 1);
        }
        setMessage(action === "subscribeCreators" ? "已批量订阅，跟随默认同步周期" : "已启用默认周期");
        return;
      } else if (action === "links") {
        const names = [
          ...new Set(
            batchLinks
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        ];
        if (names.length > 100) throw new Error("一次最多查询 100 个名称或链接");
        const abort = new AbortController();
        batchAbort.current = abort;
        let failed = 0,
          found = 0;
        for (const name of names) {
          if (abort.signal.aborted) break;
          try {
            const result = await post<{ found: number }>("lookup", { name }, "creator-sync", abort.signal);
            found += result.found;
          } catch {
            if (abort.signal.aborted) break;
            failed++;
          }
          setMessage("查询到 " + found + " 项，失败 " + failed + " 项");
          if (name !== names.at(-1)) await new Promise((resolve) => window.setTimeout(resolve, 650));
        }
      } else if (action === "enqueue") {
        const ids = Array.isArray(payload.targets) ? payload.targets : [];
        const result = { added: 0, skipped: 0 };
        const batch = payload.kind === "sync" ? newBatchId() : undefined;
        for (let i = 0; i < ids.length; i += 500) {
          const part = await post<typeof result>(action, {
            ...payload, batch, offset: i, total: ids.length, targets: ids.slice(i, i + 500),
          });
          result.added += part.added;
          result.skipped += part.skipped;
        }
        setMessage(`加入 ${result.added} 项，跳过 ${result.skipped} 项。已有计划、重复任务或不支持的素材会跳过。`);
        hadPending.current = true;
        notifySyncActivityChanged();
        if (tab === "convert") setTab("tasks");
      } else if (action === "create") {
        const record = await post<{ id: string }>("create", { name: payload.name, topic: payload.topic }, "creators");
        if (payload.provider && payload.tag) {
          await post("setSource", {
            id: record.id,
            provider: payload.provider,
            tag: payload.tag,
            autoSubscribe: payload.autoSubscribe === true,
          }, "creators");
        }
        onSelect(record.id);
        changed.current();
        setAdding(false);
        setLookup("");
        setFound(undefined);
        setMessage(payload.provider ? "已绑定主页并订阅" : payload.topic ? "已创建独立来源" : "已创建本地档案");
        setRefresh((v) => v + 1);
        return;
      } else if (
        action === "repair" && Array.isArray(payload.entries) && payload.entries.length > 500
      ) {
        const entries = payload.entries;
        let done = 0;
        try {
          while (done < entries.length) {
            const batch = entries.slice(done, done + 500);
            await post(action, { ...payload, entries: batch }, "creators");
            done += batch.length;
          }
          setMessage("审核选择已应用");
        } catch (error) {
          setMessage(`已提交 ${done} / ${entries.length} 条，请核对剩余审核项。${String(error)}`);
        } finally {
          changed.current();
          setRefresh((v) => v + 1);
        }
        return;
      } else if (
        action === "repair" ||
        action === "reviewWorks" ||
        action === "reviewSource" ||
        action === "candidate" ||
        action === "syncWindow" ||
        action === "defaults" ||
        action === "parallelism" ||
        action === "retryFailed" ||
        action === "clearTasks" ||
        action === "approve"
      ) {
        const { queued } = await post<{ queued?: number }>(action, payload, "creators");
        if (queued) hadPending.current = true;
        if (queued || action === "reviewSource" || action === "reviewWorks" || action === "retryFailed" || action === "clearTasks") {
          notifySyncActivityChanged();
        }
        if (action === "reviewWorks") {
          setMessage("审核已保存");
          hadPending.current = Array.isArray(payload.accepted) && payload.accepted.length > 0;
        }
        if (action === "repair") setMessage("审核选择已应用");
        if (action === "candidate" && !payload.dismiss && !payload.restore)
          setMessage(
            payload.creatorId
              ? "已关联到画师"
              : payload.provider === "folder"
                ? "已创建本地画师"
                : queued ? "已订阅，已加入下载队列" : "已订阅，按默认周期同步",
          );
        if (tab === "subscriptions" && action === "candidate" && !payload.dismiss) {
          setAdding(false);
          setLookup("");
          setFound(undefined);
        }
        if (action === "candidate" && payload.dismiss)
          setFound((ids) => ids?.filter((id) => id !== payload.externalId));
        if (action === "defaults") setMessage("已保存到当前 Vault，自动转换是否替换原图由「导入与转换」设置决定");
        if (action === "approve") {
          setPicked([]);
          setMessage(queued ? `已将 ${queued} 位画师加入下载队列` : "候选已处理");
        }
        if (action === "syncWindow") setMessage("已保存自动同步时段");
        changed.current();
      } else if (action === "scan" || action === "following" || action === "lookup") {
        const quick = action === "lookup" && tab === "subscriptions";
        const previous = quick ? await post<Discovery>("discovery") : undefined;
        const data = await post<Discovery & { found: number }>(action, payload);
        if (previous) {
          const existing = new Set(previous.candidates.filter((c) => c.provider === "danbooru").map((c) => c.id));
          setFound(
            data.found
              ? data.candidates.filter((c) => c.provider === "danbooru" && !existing.has(c.id)).map((c) => c.id)
              : [],
          );
          setDiscovery(data);
          setMessage(
            data.found
              ? "匹配到 " + data.found + " 项，已有候选可在批量识别中查看"
              : "未匹配到画师，请检查公开主页或尝试其他名称",
          );
          return;
        }
        setDiscovery(data);
        setIgnored(false);
        setMessage(
          (action === "lookup" ? "查询到 " + data.found + " 项，" : "") + "待确认 " + data.candidates.length + " 项",
        );
      } else {
        await post(action, payload);
        if (action === "pause" || action === "resume" || action === "cancel") {
          notifySyncActivityChanged();
        }
      }
      setRefresh((v) => v + 1);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "操作失败");
    } finally {
      batchAbort.current = null;
      setBusy(false);
    }
  }

  const normalizedFilter = deferredFilter.trim().toLowerCase();
  const matches = useMemo(
    () => (s: string) => s.toLowerCase().includes(normalizedFilter),
    [normalizedFilter],
  );
  const candidates = useMemo(
    () => (ignored ? discovery?.ignored : discovery?.candidates)?.filter((c) =>
      matches(c.name + " " + c.alias + " " + c.id),
    ) ?? [],
    [discovery, ignored, matches],
  );

  const select = (id: string) => {
    onSelect(id);
    onClose();
  };
  const subscriptions = useMemo(() => creators.filter((c) => c.subscribed), [creators]);
  const eligible = useMemo(() => subscriptions.filter((c) => c.provider), [subscriptions]);
  const visible = useMemo(
    () => subscriptions.filter((c) => matches(c.name + " " + c.aliases.join(" "))),
    [matches, subscriptions],
  );
  const chosen = useMemo(() => new Set(checked), [checked]);
  const available = useMemo(() => visible.filter((c) => c.provider), [visible]);
  const all = !!available.length && available.every((c) => chosen.has(c.id));
  const chosenIds = useMemo(
    () => eligible.filter((c) => chosen.has(c.id)).map((c) => c.id),
    [chosen, eligible],
  );
  const virtualizeSubscriptions = tab === "subscriptions" && visible.length > 50;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = !all && chosenIds.length > 0;
    }
  }, [all, chosenIds.length]);

  useLayoutEffect(() => {
    if (!virtualizeSubscriptions) return;
    const el = subListRef.current;
    if (!el) return;
    const update = () => setSubScrollMargin(el.offsetTop);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    if (body.current) observer.observe(body.current);
    return () => observer.disconnect();
  }, [adding, advanced, chosenIds.length, virtualizeSubscriptions]);

  const subVirtualizer = useVirtualizer({
    count: virtualizeSubscriptions ? visible.length : 0,
    getScrollElement: () => body.current,
    estimateSize: () => 64,
    overscan: 10,
    scrollMargin: subScrollMargin,
    initialRect: { width: 860, height: 420 },
  });
  const failure = tasks?.tasks.some((t) => t.state === "failed");
  const pending = tasks?.active || tasks?.tasks.some((t) => t.state === "running" || t.state === "queued");
  const shownCandidates =
    tab === "subscriptions"
      ? (discovery?.candidates.filter((c) => c.provider === "danbooru" && found?.includes(c.id)) ?? [])
      : candidates;
  const pickedSet = useMemo(() => new Set(picked), [picked]);
  const creatorByIdMap = useMemo(() => new Map(creators.map((person) => [person.id, person])), [creators]);
  const creatorByNameOrAliasMap = useMemo(() => {
    const map = new Map<string, (typeof creators)[number]>();
    for (const person of creators) {
      if (!map.has(person.name)) map.set(person.name, person);
      for (const alias of person.aliases) {
        if (!map.has(alias)) map.set(alias, person);
      }
    }
    return map;
  }, [creators]);
  const candidateRows = (tab === "discovery" || (tab === "subscriptions" && adding) ? shownCandidates : [])
    .slice(0, limit)
    .map((c) => {
      const payload = { provider: c.provider, externalId: c.id };
      if (tab === "discovery" && ignored)
        return (
          <div className="center-line" key={c.provider + c.id}>
            {c.name}
            <small>{c.alias}</small>
            <button disabled={busy} onClick={() => void run("candidate", { ...payload, restore: true })}>
              恢复
            </button>
          </div>
        );
      const match = creatorByNameOrAliasMap.get(c.name);
      const creatorId = selected.length === 1 ? selected[0] : match?.id;
      const candKey = c.provider + c.id;
      return (
        <div key={candKey} className="center-line">
          {tab === "discovery" && (
            <input
              type="checkbox"
              aria-label={"选择 " + c.name}
              checked={pickedSet.has(candKey)}
              onChange={(e) =>
                setPicked(
                  e.target.checked ? [...picked, candKey] : picked.filter((k) => k !== candKey),
                )
              }
            />
          )}
          <span {...(c.provider === "folder" ? hover(c.id, "folder") : {})} className="center-title" title={c.alias}>
            {c.name}
            <small> {c.provider === "folder" ? c.alias : c.provider + " " + c.id}</small>
          </span>
          {c.provider === "folder" && (
            <button
              disabled={busy}
              onClick={() => {
                setLookup(c.name);
                void run("lookup", { name: c.name });
              }}
            >
              查同名
            </button>
          )}
          {creatorId && (
            <button disabled={busy} onClick={() => void run("candidate", { ...payload, creatorId })}>
              关联到 {creatorByIdMap.get(creatorId)?.name}
            </button>
          )}
          <button disabled={busy} onClick={() => void run("candidate", payload)}>
            {c.provider === "folder" ? "新建" : "添加并订阅"}
          </button>
          <button disabled={busy} onClick={() => void run("candidate", { ...payload, dismiss: true })}>
            忽略
          </button>
        </div>
      );
    });

  function navigate(next: Tab, tool = section) {
    if (next === "discovery") {
      setAdding(false);
      setAdvanced(false);
    }
    if (next !== tab || section !== tool) body.current?.scrollTo(0, 0);
    setTab(next);
    setSection(tool);
    if (next !== tab || tool !== section) setFilter("");
    setMessage("");
    setIgnored(false);
    setLimit(80);
    if (menu.current) menu.current.open = false;
  }
  function sync(ids: string[], history = false, confirm = false) {
    if (!ids.length) {
      setMessage("没有可同步的画师");
      return;
    }
    if (
      (history || confirm) &&
      !window.confirm(
        "将按照入库偏好同步 " +
          ids.length +
          " 位创作者的" +
          (history ? "历史作品" : "更新") +
          "，已有预览不会自动执行。继续？",
      )
    )
      return;
    void run("enqueue", { kind: "sync", targets: ids, full: history, scope: ids.length === eligible.length ? "all" : undefined });
  }
  const syncAll = () => sync(eligible.map((c) => c.id));
  const addOpen = tab === "subscriptions" && adding;
  return createPortal(
    <dialog
      className={"quick-classify creator-center " + (tab === "convert" ? "is-convert" : "subscription-center")}
      ref={dialog}
      aria-label={tab === "convert" ? "图片转换" : "订阅与同步"}
      onPointerDown={(e) => {
        const box = e.currentTarget.getBoundingClientRect();
        outside.current =
          e.target === e.currentTarget &&
          (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom);
        for (const d of e.currentTarget.querySelectorAll<HTMLDetailsElement>(".sc-menu[open],.skip-menu[open]"))
          if (!d.contains(e.target as Node)) d.open = false;
      }}
      onClick={(e) => {
        if (outside.current && e.target === e.currentTarget) onClose();
        outside.current = false;
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") {
          const pop = e.currentTarget.querySelector<HTMLDetailsElement>(".sc-menu[open],.skip-menu[open]");
          if (pop) {
            e.preventDefault();
            pop.open = false;
            pop.querySelector("summary")?.focus();
          }
        }
      }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      {strip}
      {tab === "convert" ? (
        <header>
          <strong>图片转换</strong>
          <button className="center-end" onClick={onClose} aria-label="关闭">
            <X size={16} />
          </button>
        </header>
      ) : (
        <header>
          <nav>
            {(["subscriptions", "review", "tasks"] as const).map((key) => (
              <button
                key={key}
                aria-pressed={tab === key || (tab === "discovery" && key === "subscriptions")}
                onClick={() => {setShowConfirmed(false);navigate(key);}}
              >
                {headings[key]}
                {key === "review" && reviewCount > 0 && <span className="sc-count">{reviewCount}</span>}
                {key === "tasks" && (failure || pending) && (
                  <span
                    className={"sc-dot" + (failure ? " failed" : "")}
                    aria-label={failure ? "有失败任务" : "有进行中任务"}
                  />
                )}
              </button>
            ))}
          </nav>
          <div className={tab==="tasks" ? "sc-actions log-actions" : "sc-actions"}>
            {tab==="tasks" ? diagnosing?null:<LogFilters scope={logScope} filter={logFilter} setScope={setLogScope} setFilter={setLogFilter}/> : <>
            <button
              className={addOpen ? "sc-soft" : "sc-primary"}
              aria-expanded={addOpen}
              onClick={() => {
                navigate("subscriptions");
                setAdding(!addOpen);
                body.current?.scrollTo(0, 0);
              }}
            >
              <Plus size={16} />
              添加画师
            </button>
            <button className="sc-icon" aria-label="刷新" disabled={busy} onClick={() => setRefresh((v) => v + 1)}>
              <RefreshCw size={16} />
            </button>
            <details ref={menu} className="sc-menu">
              <summary aria-label="更多">
                <Ellipsis size={18} />
              </summary>
              <div className="sc-pop">
                <button onClick={() => navigate("discovery", "import")}>批量识别</button>
                <button onClick={() => navigate("discovery", "maintenance")}>订阅维护</button>
                <button
                  onClick={() => {
                    navigate("subscriptions");
                    setAdvanced(true);
                    setChecked([]);
                    setAdding(false);
                    body.current?.scrollTo(0, 0);
                  }}
                >
                  分组同步与批量订阅
                </button>
              </div>
            </details>
            </>}
            <button className="sc-icon" onClick={onClose} aria-label="关闭">
              <X size={18} />
            </button>
          </div>
        </header>
      )}
      {(message || busy) && (
        <div role="status" className="center-line">
          {message || "处理中…"}
        </div>
      )}
      <div ref={body} className="center-body">
        {tab === "review" &&
          (reviews ? (
            <CreatorInbox showConfirmed={showConfirmed} openDiagnostics={()=>{setDiagnosing(true);navigate("tasks");}} profileId={profileId} mediaAccess={mediaAccess} reviews={reviews} creators={creators} busy={busy} select={select} run={run} decide={decide} />
          ) : (
            <p>正在读取…</p>
          ))}
        {tab === "subscriptions" && (
          <>
            {adding && (
              <div className="sc-add">
                <form
                  className="sc-tools"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!busy && lookup.trim()) {
                      setFound(undefined);
                      void run("lookup", { name: lookup.trim() });
                    }
                  }}
                >
                  <label className="sc-lookup">
                    <Link2 size={16} />
                    <input
                      ref={input}
                      disabled={busy}
                      aria-label="画师名称或主页"
                      value={lookup}
                      onChange={(e) => {
                        setLookup(e.target.value);
                        setFound(undefined);
                        setMessage("");
                      }}
                      placeholder="粘贴创作者主页链接（Pixiv/X/Misskey/Mastodon/Bluesky/Bilibili/Danbooru）或输入名称"
                    />
                  </label>
                  <button className="sc-primary" disabled={busy || !lookup.trim()}>
                    查找画师
                  </button>
                </form>
                <div className="sc-tools">
                  {(() => {
                    const trimmed = lookup.trim();
                    const unsupported = isUnsupportedSyncUrl(trimmed);
                    const homepage = !unsupported ? parseCreatorHomepageUrl(trimmed) : null;
                    return <>
                      {homepage && (
                        <button
                          className="sc-primary"
                          disabled={busy}
                          onClick={() => void run("create", {
                            name: homepage.label,
                            provider: homepage.provider,
                            tag: homepage.tag,
                            autoSubscribe: true,
                          })}
                        >
                          按 {sites[homepage.provider]} 主页添加并订阅
                        </button>
                      )}
                      {unsupported && <small role="alert">{UNSUPPORTED_SYNC_MESSAGE}</small>}
                    </>;
                  })()}
                  <button
                    className="sc-link"
                    disabled={busy || !lookup.trim()}
                    onClick={() => void run("create", { name: lookup.trim() })}
                  >
                    仅建本地档案
                  </button>
                  <button
                    className="sc-link"
                    disabled={busy || !lookup.trim()}
                    onClick={() => void run("create", { name: lookup.trim(), topic: true })}
                  >
                    创建独立来源
                  </button>
                  <small>粘贴主页链接可直接添加并订阅，或通过 Danbooru 自动匹配其他站点</small>
                </div>
                {found && (
                  <>
                    {candidateRows}
                    <button className="sc-link" onClick={() => navigate("discovery", "import")}>
                      查看全部候选 ›
                    </button>
                  </>
                )}
              </div>
            )}
            {chosenIds.length ? (
              <div className="sc-tools sc-context">
                <label>
                  <input type="checkbox" checked onChange={() => setChecked([])} />
                  已选 {chosenIds.length} 位
                </label>
                <button disabled={busy} onClick={() => sync(chosenIds, false, true)}>
                  立即同步
                </button>
                <button disabled={busy} title="重新扫描全部作品并下载本地缺失的媒体（包括曾删除的自动同步文件）" onClick={() => sync(chosenIds, true)}>
                  全部同步（补全缺失）
                </button>
                <button className="sc-link" onClick={() => setChecked([])}>
                  取消
                </button>
              </div>
            ) : (
              <>
                <div className="sc-tools sc-context">
                  <label className="sc-search">
                    <Search size={16} />
                    <input
                      type="search"
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                      placeholder="搜索画师或别名"
                    />
                  </label>
                  <button disabled={busy || !eligible.length} onClick={syncAll}>
                    全部同步
                  </button>
                </div>
                {advanced && (
                  <div className="sc-tools sc-advanced">
                    <select aria-label="批量范围" value={batch} onChange={(e) => setBatch(e.target.value)}>
                      <option value="selected">图库所选创作者</option>
                      <option value="subscriptions">我的订阅</option>
                      {directory?.groups.map((g) => (
                        <option value={g.id} key={g.id}>
                          {g.name}
                        </option>
                      ))}
                    </select>
                    <label>
                      <input type="checkbox" checked={full} onChange={(e) => setFull(e.target.checked)} />
                      补全历史
                    </label>
                    <button disabled={busy || !targets.length} onClick={() => sync(targets, full, true)}>
                      批量同步 {targets.length} 位
                    </button>
                    {!!unsubscribed.length && (
                      <button
                        disabled={busy}
                        onClick={() => {
                          if (
                            window.confirm(
                              `订阅全部 ${unsubscribed.length} 位已绑定来源的未订阅画师？包括曾取消订阅的画师，不受搜索筛选影响。\n将跟随默认周期，首次同步可能补全历史。`,
                            )
                          )
                            void run("subscribeCreators");
                        }}
                      >
                        批量订阅 · {unsubscribed.length}
                      </button>
                    )}
                    {!!manual.length && (
                      <button
                        disabled={busy}
                        onClick={() => {
                          if (
                            window.confirm(
                              "让 " + manual.length + " 位仅手动同步的已订阅画师跟随默认周期？首次同步会补全历史。",
                            )
                          )
                            void run("scheduleSubscriptions");
                        }}
                      >
                        开启自动同步 · {manual.length}
                      </button>
                    )}

                    <button onClick={() => setAdvanced(false)}>收起</button>
                  </div>
                )}
              </>
            )}
            <div className="sc-meta">
              <label>
                <input
                  type="checkbox"
                  aria-label="全选当前可同步画师"
                  checked={all}
                  disabled={!available.length}
                  ref={selectAllRef}
                  onChange={() => setChecked(all ? [] : available.map((c) => c.id))}
                />
                共 {visible.length} 位订阅
              </label>
              <span>
                {directory?.enabled === false
                  ? "全局自动同步已关闭"
                  : !scheduled.length
                    ? "暂无定时同步"
                    : nextDue <= Date.now()
                      ? "已到同步时间，等待调度"
                      : "下次自动同步 " +
                        new Date(nextDue).toLocaleString("zh-CN", {
                          ...(new Date(nextDue).toDateString() === new Date().toDateString()
                            ? {}
                            : { month: "numeric", day: "numeric" }),
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
              </span>
            </div>
            {!visible.length && (
              <div className="sc-empty">{!directory ? "正在读取…" : filter ? "没有匹配的画师" : "暂无订阅"}</div>
            )}
            {(() => {
              const renderSubRow = (c: CreatorDirectory["creators"][number], index: number) => {
                const summary = creatorSummary(profileId, c.id);
                const avatar = c.avatar ?? summary?.avatar ?? null;
                const lastSync = summary?.lastSync;
                const badges = new Set([
                  c.provider ? sites[c.provider] : "未绑定",
                  ...Object.entries(sites)
                    .filter(([key]) => c.extras[key])
                    .map(([, label]) => label),
                ]);
                return (
                  <div className="sc-row sc-person" key={c.id}>
                    <input
                      type="checkbox"
                      aria-label={"选择 " + c.name}
                      checked={chosen.has(c.id)}
                      disabled={!c.provider}
                      onChange={(e) =>
                        setChecked(e.target.checked ? [...checked, c.id] : checked.filter((id) => id !== c.id))
                      }
                    />
                    <button className="sc-person-main" onClick={() => select(c.id)}>
                      <span className="sc-avatar" data-tone={index % 3}>
                        {Array.from(c.name)[0]}
                        {avatar && (
                          <img
                            key={creatorAvatarKey(avatar)}
                            loading="lazy"
                            alt=""
                            src={creatorAvatarUrl(avatar, mediaAccess)}
                            onError={(e) => {
                              e.currentTarget.hidden = true;
                            }}
                          />
                        )}
                      </span>
                      <span className="sc-fill">
                        <strong className={c.topic ? undefined : "artist-name"}>{c.name}</strong>
                        {[...badges].map((site) => (
                          <span key={site} className="sc-tag">
                            {site}
                          </span>
                        ))}
                        <small title={c.syncError ?? ""}>
                          {c.review
                            ? "待审核"
                            : c.syncError
                              ? "检查失败"
                              : c.hours === -1
                                ? "跟随全局"
                                : c.hours
                                  ? "每 " + c.hours + " 小时"
                                  : "仅手动"}
                          {c.strategy === "all" ? " · 全部所选来源" : c.strategy === "priority" ? " · 按优先级" : ""} ·{" "}
                          {c.count} 张
                        </small>
                      </span>
                    </button>
                    <time>{relativeTime(lastSync)}</time>
                    <button
                      className="sc-icon"
                      aria-label={"同步 " + c.name}
                      disabled={busy || !c.provider}
                      onClick={() => sync([c.id])}
                    >
                      <RefreshCw size={16} />
                    </button>
                  </div>
                );
              };
              if (!virtualizeSubscriptions) {
                return visible.map((c, index) => renderSubRow(c, index));
              }
              return (
                <div
                  ref={subListRef}
                  style={{ position: "relative", height: subVirtualizer.getTotalSize(), width: "100%" }}
                >
                  {subVirtualizer.getVirtualItems().map((vRow) => {
                    const c = visible[vRow.index];
                    if (!c) return null;
                    return (
                      <div
                        key={c.id}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          transform: `translateY(${vRow.start - subScrollMargin}px)`,
                        }}
                      >
                        {renderSubRow(c, vRow.index)}
                      </div>
                    );
                  })}
                </div>
              );
            })()}
          </>
        )}
        {tab==="tasks" && <>
          <div className="sc-tools source-tabs">
            <div>
              <button aria-pressed={!diagnosing} onClick={()=>setDiagnosing(false)}>批次记录</button>
              <button aria-pressed={diagnosing} onClick={()=>setDiagnosing(true)}>来源诊断</button>
            </div>
            <small>{checkTime(diagnosing && health?health.updated:logUpdated)} 更新</small>
          </div>
          {diagnosing && (health ? <SourceDiagnostics reviews={health} {...{creators,busy,profileId,mediaAccess,progress}}
            check={recheck} network={onNetwork} openReview={()=>{setShowConfirmed(true);navigate("review");}}/> : <p>正在读取…</p>)}
        </>}
        {tab === "tasks" && !diagnosing &&
          (tasks ? (
            <CreatorTaskLog onTools={onTools} names={namesMap} profileId={profileId} mediaAccess={mediaAccess} tasks={tasks} busy={busy} scope={logScope} filter={logFilter} select={select} run={run} />
          ) : (
            <p>正在读取…</p>
          ))}
        {tab === "discovery" && (
          <>
            <div className="sc-tools">
              <button className="sc-link" onClick={() => navigate("subscriptions")}>
                <ArrowLeft size={15} />
                返回我的订阅
              </button>
              <strong>{section === "maintenance" ? "订阅维护" : "批量识别"}</strong>
              <input
                type="search"
                placeholder="搜索名称或状态"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
            {section === "import" && (
              <>
                <div className="center-line">
                  <button disabled={busy} onClick={() => void run("scan")}>
                    扫描未绑定文件夹
                  </button>
                  <input placeholder="Pixiv 用户 ID" value={userId} onChange={(e) => setUserId(e.target.value)} />
                  <button disabled={busy || !/^\d+$/.test(userId)} onClick={() => void run("following", { userId })}>
                    读取关注
                  </button>
                </div>
                <details>
                  <summary className="center-line">批量识别名称和主页</summary>
                  <div className="center-line">
                    <textarea
                      rows={4}
                      value={batchLinks}
                      placeholder="每行一个公开名称或主页，最多 100 行"
                      onChange={(e) => setBatchLinks(e.target.value)}
                    />
                    <button disabled={busy || !batchLinks.trim()} onClick={() => void run("links")}>
                      批量查询 Danbooru
                    </button>
                    {batchAbort.current && <button onClick={() => batchAbort.current?.abort()}>停止查询</button>}
                  </div>
                </details>
              </>
            )}
            {section === "maintenance" && (
              <>
                <CreatorMaintenance
                  profileId={profileId}
                  people={creators}
                  selected={selected}
                  filter={filter}
                  refresh={refresh}
                  onChanged={() => {
                    changed.current();
                    setRefresh((v) => v + 1);
                  }}
                />
                <div className="center-line">
                  健康检查 · {discovery?.issues.length ?? 0} 项
                  <button onClick={() => setIgnored((v) => !v)}>
                    {ignored ? "返回候选" : "已忽略 " + (discovery?.ignored.length ?? 0)}
                  </button>
                  {ignored ? "已忽略" : "候选"} · {candidates.length} 项
                </div>
                {!ignored &&
                  discovery?.issues
                    .filter((issue) => matches(issue.name + " " + issue.issue))
                    .slice(0, limit)
                    .map((issue, index) => (
                      <div className="center-line" key={issue.id + index}>
                        <button {...hover(issue.id)} onClick={() => select(issue.id)}>
                          <span className={topics.has(issue.id) ? undefined : "artist-name"}>{issue.name}</span>
                        </button>
                        <small>{issue.issue}</small>
                      </div>
                    ))}
              </>
            )}
            {!ignored && candidates.length > 0 && (
              <div className="center-line">
                <button onClick={() => setPicked(candidates.slice(0, 500).map((c) => c.provider + c.id))}>
                  选择前 {Math.min(500, candidates.length)} 项
                </button>
                {([false, true] as const).map((dismiss) => {
                  const entries = candidates
                    .filter((c) => pickedSet.has(c.provider + c.id))
                    .map((c) => ({ provider: c.provider, externalId: c.id, dismiss }));
                  return (
                    <button
                      key={String(dismiss)}
                      disabled={busy || !entries.length}
                      onClick={() => {
                        if (
                          window.confirm(
                            (dismiss ? "忽略" : "新建画师并订阅已绑定来源，共 ") + entries.length + " 项？",
                          )
                        )
                          void run("approve", { entries });
                      }}
                    >
                      {dismiss ? "忽略" : "新建"} {entries.length} 项
                    </button>
                  );
                })}
              </div>
            )}
            {candidateRows}
          </>
        )}
        {tab === "convert" && tasks && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              const defaults = (e.nativeEvent as SubmitEvent).submitter?.getAttribute("name") === "defaults";
              if (
                !defaults &&
                replace &&
                !window.confirm("符合条件的图片将被转换，原始文件内容会被替换。此操作不能撤销，继续？")
              )
                return;
              void run(defaults ? "defaults" : "enqueue", {
                kind: "convert",
                targets: assets,
                options: {
                  format: form.get("format"),
                  quality: Number(form.get("quality")),
                  effort: Number(form.get("effort")),
                  minBytes: Math.round(Number(form.get("size")) * 1024 ** 2),
                  minSaving: Number(form.get("saving")),
                  replace,
                },
              });
            }}
          >
            <div className="center-line">
              已选择 {assets.length} 项 <small>每批至多 500 张静态图片</small>
            </div>
            <div className="center-line">
              <select name="format" defaultValue={tasks.defaults.format} aria-label="格式">
                <option value="avif">AVIF</option>
                <option value="webp">WebP</option>
              </select>
              <label>
                质量{" "}
                <input type="number" name="quality" defaultValue={tasks.defaults.quality} min={1} max={100} required />
              </label>
              <label>
                编码强度{" "}
                <input type="number" name="effort" defaultValue={tasks.defaults.effort} min={0} max={6} required />
              </label>
            </div>
            <div className="center-line">
              <label>
                最小原图 MiB{" "}
                <input
                  type="number"
                  name="size"
                  defaultValue={Number((tasks.defaults.minBytes / 1024 ** 2).toFixed(2))}
                  min={0}
                  max={1024}
                  step={0.01}
                  required
                />
              </label>
              <label>
                至少节省 %{" "}
                <input type="number" name="saving" defaultValue={tasks.defaults.minSaving} min={0} max={100} required />
              </label>
            </div>
            <div className="center-line">
              <label>
                <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
                替换原图
              </label>
              <button name="defaults" disabled={busy}>
                保存为默认参数
              </button>
              <button disabled={busy || !assets.length}>{replace ? "转换并替换" : "转换为副本"}</button>
            </div>
          </form>
        )}
        {tab === "discovery" && Math.max(candidates.length, discovery?.issues.length ?? 0) > limit && (
          <button onClick={() => setLimit((v) => v + 80)}>显示更多</button>
        )}
      </div>
      {tab === "tasks" && !diagnosing && tasks && !tasks.progress?.paused &&
        (tasks.active || tasks.tasks.some(t => t.kind === "sync" && t.state === "running")) && (
          <div className="sc-info sp-notice">
            <Info size={15} />
            后台同步运行中，关闭窗口不会中断
          </div>
        )}
      {tab === "convert" && (
        <footer>
          跳过动画、已变更的原件和未达到节省门槛的图片。<button onClick={onClose}>关闭</button>
        </footer>
      )}
    </dialog>,
    document.body,
  );
}
