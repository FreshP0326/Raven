import { useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { observeNonZeroRect } from "../virtual-rect";
import {
  ArrowUpRight,
  Bell,
  BellOff,
  Check,
  CheckCheck,
  Copy,
  Download,
  Folder,
  FolderHeart,
  GitMerge,
  Globe,
  Link,
  Pause,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Sparkles,
  Star,
  Trash2,
  UserRoundCog,
  Users,
  X,
} from "lucide-react";
import type { CreatorDirectory, CreatorDetail } from "../../server/vault/index";
import { useCreatorOrder } from "../creator-order";
import { api } from "../api";
import { creatorAction } from "../menu-actions";
import { notifySyncActivityChanged } from "../sync-status";
import { request } from "./CreatorSyncControls";
import { sourceLinks } from "./CreatorProfile";
import { ShareRow, type ShareAction } from "./ShareDialog";
import { Row, Divider } from "./ContextMenu";

export type CreatorEdit = {
  id: string;
  name: string;
  kind: "renameGroup" | "newGroup" | "edit" | "members" | "merge" | "bind";
  note?: string;
};
type Props = {
  openShare?: ShareAction;
  directory: CreatorDirectory;
  profileId: string;
  id: string;
  group: boolean;
  report: (e: unknown) => void;
  refresh: () => void;
  review: () => void;
  sync: (ids: string[], full?: boolean) => void;
  similar: (id: string) => void;
  removeGroup: (id: string, name: string) => void;
  remove: (kind: "creator" | "source", id: string, name: string) => void;
  edit: (action: CreatorEdit) => void;
};
export function CreatorRows({
  openShare,
  directory,
  profileId,
  id,
  group,
  report,
  refresh,
  sync,
  review,
  similar,
  removeGroup,
  remove,
  edit,
}: Props) {
  const { order, change } = useCreatorOrder(profileId);
  const pinned = order.pins.includes(id);
  const person = directory.creators.find((c) => c.id === id);
  const [detail, setDetail] = useState<CreatorDetail>();
  const [status, setStatus] = useState<Awaited<ReturnType<typeof request>>>();
  const configured = !!person?.provider;
  useEffect(() => {
    if (group) return;
    const ctrl = new AbortController();
    api<CreatorDetail>("/api/admin/creators?" + new URLSearchParams({ profileId, creatorId: id }), {
      signal: ctrl.signal,
    })
      .then(setDetail)
      .catch((e) => {
        if (!ctrl.signal.aborted) report(e);
      });
    let timer: number | undefined;
    async function poll() {
      try {
        const next = await request(profileId, id, "status");
        if (ctrl.signal.aborted) return;
        setStatus(next);
        if (next.running || ["queued", "running"].includes(next.task?.state ?? ""))
          timer = window.setTimeout(poll, 1500);
      } catch (e) {
        if (!ctrl.signal.aborted) report(e);
      }
    }
    if (configured) void poll();
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [profileId, id, group, configured]);
  if (group) {
    const g = directory.groups.find((g) => g.id === id);
    if (!g) return null;
    const targets = directory.creators.filter((c) => c.groups.includes(id) && c.provider).map((c) => c.id);
    return (
      <>
        <Row icon={Pencil} run={() => edit({ id, name: g.name, kind: "renameGroup" })}>
          重命名分组
        </Row>
        <Row icon={Users} run={() => edit({ id, name: g.name, kind: "members" })}>
          管理分组内创作者…
        </Row>
        <Row icon={RefreshCw} disabled={!targets.length} run={() => sync(targets)}>
          一键同步组内创作者
        </Row>
        <Divider />
        <Row danger icon={Trash2} run={() => removeGroup(id, g.name)}>
          删除分组…
        </Row>
      </>
    );
  }
  if (!person) return null;
  const { topic, name, groups, favorite, subscribed } = person;
  const links = [...sourceLinks(person, detail)];
  const task = status?.task;
  const plan = status?.plan;
  const active = status?.running || task?.state === "running" || task?.state === "queued";
  const resume = task?.state === "paused" || task?.state === "failed";
  const mutate = (action: string, payload: Record<string, unknown>) =>
    creatorAction(profileId, action, { id, ...payload })
      .then(refresh)
      .catch(report);
  const control = (action: "pause" | "cancel" | "resume") =>
    request(profileId, id, action, task ? { id: task.id } : {})
      .then(() => {
        notifySyncActivityChanged();
        refresh();
      })
      .catch(report);
  const home = (
    <Row
      icon={Globe}
      disabled={!links.length}
      run={() => window.open(links[0]?.[1], "_blank", "noopener,noreferrer")}
      sub={
        links.length > 1 ? (
          <>
            {links.map(([label, url]) => (
              <Row key={label} icon={ArrowUpRight} run={() => window.open(url, "_blank", "noopener,noreferrer")}>
                {label}
              </Row>
            ))}
          </>
        ) : undefined
      }
    >
      {topic ? "在浏览器中打开" : "打开主页"}
    </Row>
  );
  return (
    <>
      {active ? (
        <>
          {task && (
            <Row icon={Pause} run={() => control("pause")}>
              暂停同步
            </Row>
          )}
          <Row icon={X} run={() => control("cancel")}>
            取消同步
          </Row>
        </>
      ) : plan?.review ? (
        <Row icon={CheckCheck} run={review}>
          审核同步作品…
        </Row>
      ) : plan && !task ? (
        <Row
          icon={RefreshCw}
          run={() => request(profileId, id, "start", { planId: plan.id }).then(refresh).catch(report)}
        >
          继续同步
        </Row>
      ) : (
        <>
          <Row icon={RefreshCw} disabled={!configured || !status} run={() => (resume ? control("resume") : sync([id]))}>
            {resume ? (task?.state === "failed" ? "重试同步" : "继续同步") : topic ? "立即同步" : "立即同步作品"}
          </Row>
          {!active && !plan && !resume && (
            <Row icon={Download} disabled={!configured || !status} run={() => {
              if (window.confirm("手动全部同步将重新扫描该创作者的全部作品，并下载本地缺失的媒体（包括此前已删除的自动同步文件）。继续？")) {
                sync([id], true);
              }
            }}>
              全部同步（补全缺失）
            </Row>
          )}
        </>
      )}
      <Row
        icon={FolderHeart}
        sub={
          <>
            {directory.groups.map((g) => (
              <Row
                keep
                active={groups.includes(g.id)}
                key={g.id}
                icon={groups.includes(g.id) ? Check : Folder}
                run={() => mutate("group", { groupId: g.id, member: !groups.includes(g.id) })}
              >
                {g.name}
              </Row>
            ))}
            {!!directory.groups.length && <Divider />}
            <Row icon={Plus} run={() => edit({ kind: "newGroup", name: "", id })}>
              新建分组…
            </Row>
          </>
        }
      >
        设置所属分组…
      </Row>
      <Row icon={pinned ? PinOff : Pin} run={() => change({
        pins: pinned ? order.pins.filter(pin => pin !== id) : [...order.pins, id],
      })}>
        {pinned ? "取消置顶" : "置顶"}
      </Row>
      {topic ? (
        <>
          {home}
          <Row icon={Link} run={() => edit({ kind: "bind", id, name })}>
            绑定到创作者…
          </Row>
        </>
      ) : (
        <>
          <Row
            icon={UserRoundCog}
            disabled={!configured}
            run={async () => {
              const results = await Promise.allSettled([
                creatorAction(profileId, "fetchAvatars", { id, force: true }),
                creatorAction(profileId, "probe", { ids: [id], completeHomepage: true }),
              ]);
              refresh();
              for (const result of results) if (result.status === "rejected") report(result.reason);
            }}
          >
            同步头像与资料
          </Row>
          <Row
            icon={subscribed ? BellOff : Bell}
            disabled={!configured && !subscribed}
            run={() => mutate("update", { subscribed: !subscribed })}
          >
            {subscribed ? "取消订阅" : "订阅"}
          </Row>
          <Divider />
          <Row icon={Star} run={() => mutate("update", { favorite: !favorite })}>
            {favorite ? "取消收藏" : "收藏"}
          </Row>
          <Row icon={CheckCheck} disabled={!detail?.unread} run={() => mutate("readCreatorFeed", {})}>
            全部标为已读
          </Row>
          <Divider />
          <Row icon={Pencil} disabled={!detail} run={() => edit({ kind: "edit", id, name, note: detail?.note })}>
            编辑创作者信息…
          </Row>
          {home}
          <Row icon={Copy} run={() => navigator.clipboard.writeText(name).catch(report)}>
            复制名称
          </Row>
          {!topic && openShare && <ShareRow target={{ kind: "creator", id, name }} open={openShare} />}
          <Divider />
          <Row icon={Sparkles} run={() => similar("creator:" + id)}>
            检查相似图片
          </Row>
          <Row icon={GitMerge} run={() => edit({ kind: "merge", id, name })}>
            合并到其他创作者…
          </Row>
        </>
      )}
      <Divider />
      <Row icon={Trash2} danger run={() => remove(topic ? "source" : "creator", id, name)}>
        {topic ? "删除来源…" : "删除创作者…"}
      </Row>
    </>
  );
}

const observePeopleRect = observeNonZeroRect<HTMLDivElement, Element>({ width: 320, height: 320 });

export function CreatorEditor({
  value,
  directory,
  profileId,
  close,
  done,
}: {
  value: CreatorEdit;
  directory: CreatorDirectory;
  profileId: string;
  close: () => void;
  done: (target?: string) => void;
}) {
  const { kind, id } = value;
  const [name, setName] = useState(value.name);
  const [note, setNote] = useState(value.note ?? "");
  const [filter, setFilter] = useState("");
  const [target, setTarget] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const [changes, setChanges] = useState(new Map<string, boolean>());
  const merge = kind === "merge" || kind === "bind";
  const eligiblePeople = useMemo(
    () =>
      directory.creators
        .filter((c) => !c.topic && c.id !== id)
        .map((creator) => ({ creator, lower: creator.name.toLowerCase() })),
    [directory.creators, id],
  );
  const people = useMemo(() => {
    const needle = filter.toLowerCase();
    if (!needle) return eligiblePeople.map((entry) => entry.creator);
    return eligiblePeople.filter((entry) => entry.lower.includes(needle)).map((entry) => entry.creator);
  }, [eligiblePeople, filter]);
  const listRef = useRef<HTMLDivElement>(null);
  const peopleVirtualizer = useVirtualizer({
    enabled: merge || kind === "members",
    count: people.length,
    getScrollElement: () => listRef.current,
    observeElementRect: observePeopleRect,
    getItemKey: (index) => people[index]?.id ?? index,
    estimateSize: () => 32,
    measureElement: (el) => {
      const height = el.getBoundingClientRect().height;
      return height > 0 ? height : 32;
    },
    overscan: 6,
    initialRect: { width: 320, height: 320 },
  });
  const virtualizerRef = useRef(peopleVirtualizer);
  virtualizerRef.current = peopleVirtualizer;
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
    virtualizerRef.current.scrollToOffset(0);
  }, [filter, kind, id]);
  async function save() {
    setBusy(true);
    try {
      if (kind === "members") await creatorAction(profileId, "groupMembers", { id, changes: [...changes] });
      else if (merge) await creatorAction(profileId, "mergeCreator", { id, target });
      else if (kind === "newGroup") await creatorAction(profileId, "createGroup", { name, memberId: id });
      else if (kind === "edit") await creatorAction(profileId, "update", { id, name, note });
      else await creatorAction(profileId, "renameGroup", { id, name });
      done(target || undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败");
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      className="trash-confirm ctx-editor"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <h2>
        {
          {
            merge: "合并到其他创作者",
            bind: "绑定到创作者",
            members: "管理分组内创作者",
            edit: "编辑创作者信息",
            newGroup: "新建分组",
            renameGroup: "重命名分组",
          }[kind]
        }
      </h2>
      {merge || kind === "members" ? (
        <>
          <p>
            {name}
            {merge
              ? " 的作品、来源与分组将转给所选创作者，原档案将移除，仅保留目标档案的头像、备注和同步设置。此操作无法撤销。"
              : ""}
          </p>
          <input placeholder="搜索创作者" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <div ref={listRef} className="ctx-people">
            <div style={{ position: "relative", height: peopleVirtualizer.getTotalSize(), width: "100%" }}>
              {peopleVirtualizer.getVirtualItems().map((vRow) => {
                const c = people[vRow.index];
                if (!c) return null;
                return (
                  <label
                    key={c.id}
                    data-index={vRow.index}
                    ref={peopleVirtualizer.measureElement}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${vRow.start}px)`,
                    }}
                  >
                    <input
                      type={merge ? "radio" : "checkbox"}
                      checked={merge ? target === c.id : (changes.get(c.id) ?? c.groups.includes(id))}
                      onChange={(e) =>
                        merge ? setTarget(c.id) : setChanges(new Map(changes).set(c.id, e.target.checked))
                      }
                    />
                    {c.name}
                  </label>
                );
              })}
            </div>
          </div>
        </>
      ) : (
        <>
          <input aria-label="名称" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
          {kind === "edit" && (
            <textarea placeholder="备注" maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <footer>
        <button disabled={busy} onClick={close}>
          取消
        </button>
        <button
          className={merge ? "is-danger" : "is-primary"}
          disabled={busy || !name.trim() || (merge && !target)}
          onClick={() => void save()}
        >
          {merge ? "确认合并" : "保存"}
        </button>
      </footer>
    </dialog>
  );
}
