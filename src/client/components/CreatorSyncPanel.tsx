import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, GripVertical, Plus, X } from "lucide-react";
import { defaultSubscription, parseCreatorHomepageUrl, PRIMARY_SYNC_PROVIDERS, sites,
  type AccountPreference, type Provider, type Subscription } from "../../server/subscription";
import type { CreatorDetail, CreatorDirectory } from "../../server/vault/index";
import { SiteLogo } from "./SiteLogo";
import { ToggleSwitch } from "./ToggleSwitch";
import "./creator-sync-panel.css";

type Person = CreatorDirectory["creators"][number];
type Binding = Person["accounts"][number];
type Props = {
  visible: boolean;
  person: Person;
  detail: CreatorDetail;
  subscribe: boolean;
  busy: boolean;
  message: string;
  actions: ReactNode;
  onHistory: () => void;
  submit: (action: "saveSync" | "setSource", payload: Record<string, unknown>) => Promise<boolean | undefined>;
};

function ruleFields(rules: Person["rules"]) {
  return {
    ratings: rules.ratings ?? [],
    includeTags: rules.includeTags?.join(", ") ?? "",
    excludeTags: rules.excludeTags?.join(", ") ?? "",
    initialAfter: rules.initialAfter?.slice(0, 10) ?? "",
    maxItems: rules.maxItems?.toString() ?? "",
    includeVideos: rules.includeVideos?.toString() ?? "inherit",
    convert: rules.convert ?? "inherit",
  };
}

const tags = (value: string) => value.split(/[,，]/).map(t => t.trim()).filter(Boolean);
const keyOf = (a: Binding) => a.provider + ":" + a.tag;
const siteName = (provider: Provider) => provider === "gallery" ? "Gallery" : sites[provider];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function boundAccounts(person: Person, detail: CreatorDetail, policy: Subscription): AccountPreference[] {
  // Extra accounts replace the primary for that site, including the empty suppression marker.
  const accounts = [...person.accounts];
  if (person.provider && person.sourceTag && !accounts.some(a => a.provider === person.provider))
    accounts.push({ provider: person.provider, tag: person.sourceTag });
  const pixiv = detail.identities.filter(a => a.provider === "pixiv" && /^\d+$/.test(a.tag)).map(a => a.tag).sort()[0];
  if (person.provider && pixiv && !accounts.some(a => a.provider === "pixiv"))
    accounts.push({ provider: "pixiv", tag: pixiv });

  const prefs = new Map(policy.accounts?.map((a, index) => [keyOf(a), { index, enabled: a.enabled }]));
  const rank = (a: Binding) => {
    const site = policy.order.indexOf(a.provider);
    return prefs.get(keyOf(a))?.index ?? prefs.size + (site < 0 ? policy.order.length : site);
  };
  return accounts.filter(a => a.tag).sort((a, b) => rank(a) - rank(b)).map(a => ({
    ...a, enabled: policy.order.includes(a.provider) && (prefs.get(keyOf(a))?.enabled ?? true),
  }));
}

function AddSource({ busy, subscribe, bind }: {
  busy: boolean;
  subscribe: boolean;
  bind: (source: Binding, append: boolean) => Promise<boolean | undefined>;
}) {
  const [open, setOpen] = useState(false);
  const [provider, setProvider] = useState<Provider>("gelbooru");
  const [tag, setTag] = useState("");
  const [append, setAppend] = useState(true);
  function close() {
    setOpen(false);
    setTag("");
    setAppend(true);
  }
  if (!open) return <button className="sync-add" type="button" onClick={() => setOpen(true)}>
    <Plus size={15}/>添加绑定来源
  </button>;
  return <form className="sync-bind" onSubmit={async e => {
    e.preventDefault();
    if (await bind({ provider, tag: tag.trim() }, append)) close();
  }}>
    <div className="sync-fields">
      <select aria-label="来源站点" value={provider} onChange={e => setProvider(e.target.value as Provider)}>
        {[...PRIMARY_SYNC_PROVIDERS, "gallery" as const].map(p => <option key={p} value={p}>{siteName(p)}</option>)}
      </select>
      <input autoFocus required maxLength={200} aria-label="账号 ID / 主页链接" placeholder="账号 ID / 主页链接" value={tag}
        onChange={e => {
          setTag(e.target.value);
          const detected = parseCreatorHomepageUrl(e.target.value);
          if (detected) setProvider(detected.provider);
        }}/>
    </div>
    <ToggleSwitch compact checked={append} disabled={busy} onChange={setAppend} label="同站追加，保留原账号"/>
    {subscribe && <small>添加后将按默认周期订阅，首次同步可能补全历史。</small>}
    <div className="sync-bind-actions">
      <button type="button" onClick={close}>取消</button>
      <button className="profile-primary" disabled={busy || !tag.trim()}>确认添加</button>
    </div>
  </form>;
}

function AccountRows({ rows, change, remove }: {
  rows: AccountPreference[];
  change: (next: AccountPreference[]) => void;
  remove: (account: Binding) => void;
}) {
  const [drag, setDrag] = useState<number>();
  const [target, setTarget] = useState<number>();
  const first = rows.findIndex(a => a.enabled);
  function move(from: number, to: number) {
    if (from === to || to < 0 || to >= rows.length) return;
    const next = rows.slice();
    next.splice(to, 0, ...next.splice(from, 1));
    change(next);
  }
  return rows.map((row, i) => {
    const { provider, tag, enabled } = row;
    const label = siteName(provider) + " " + tag;
    return <div className="sync-account" key={keyOf(row)} data-target={target === i || undefined}
      onDragOver={e => { if (drag !== undefined) { e.preventDefault(); setTarget(i); } }}
      onDrop={e => { e.preventDefault(); if (drag !== undefined) move(drag, i); setTarget(undefined); setDrag(undefined); }}>
      <button type="button" className="sync-grip" draggable title="拖动或用 ↑ ↓ 调整优先级"
        aria-label={label + "，第 " + (i + 1) + " 位，按上下方向键调序"} aria-keyshortcuts="ArrowUp ArrowDown"
        onDragStart={e => { e.dataTransfer.setData("text/plain", String(i)); e.dataTransfer.effectAllowed = "move"; setDrag(i); }}
        onDragEnd={() => { setTarget(undefined); setDrag(undefined); }}
        onKeyDown={e => {
          if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
          e.preventDefault();
          move(i, i + (e.key === "ArrowUp" ? -1 : 1));
        }}><GripVertical size={16}/></button>
      <span className="sync-logo"><SiteLogo site={provider === "gallery" ? parseCreatorHomepageUrl(tag)?.gallerySite ?? provider : provider}/></span>
      <strong>{siteName(provider)}</strong>
      <span className="sync-handle" title={tag}>{tag.replace(/^https:\/\/x\.com\//, "@")}</span>
      {first === i && <span className="sync-preferred">首选</span>}
      <ToggleSwitch compact checked={enabled} ariaLabel={label + " 参与下载"}
        onChange={value => change(rows.map(a => a === row ? { ...a, enabled: value } : a))}/>
      <button className="sync-remove" type="button" aria-label={"移除 " + label} title="移除绑定" onClick={() => remove(row)}><X size={15}/></button>
    </div>;
  });
}

export function CreatorSyncPanel({ visible, person, detail, busy, subscribe, actions, message, onHistory, submit }: Props) {
  const [draft, setDraft] = useState<Subscription | null>();
  const [fields, setFields] = useState<ReturnType<typeof ruleFields>>();
  const [interval, setIntervalHours] = useState<number>();
  const [toast, setToast] = useState("");
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(""), 2500);
    return () => window.clearTimeout(timer);
  }, [toast]);
  if (!visible) return null;

  const global = detail.globalSubscription ?? defaultSubscription;
  const override = draft === undefined ? detail.subscription : draft;
  const policy = override ?? global;
  const rows = boundAccounts(person, detail, policy);
  const savedHours = person.subscribed ? person.hours ?? 0 : -1;
  const hours = interval ?? savedHours;
  const rules = fields ?? ruleFields(person.rules);
  const defaults = ruleFields({});
  const custom = (Object.keys(defaults) as (keyof typeof defaults)[]).filter(k => !same(rules[k], defaults[k])).length;
  const rulesChanged = !same(rules, ruleFields(person.rules));
  const savedPolicy = detail.subscription ?? global;
  const policyChanged = draft === null ? detail.subscription != null :
    policy.mode !== savedPolicy.mode || policy.review !== savedPolicy.review ||
    !same(rows, boundAccounts(person, detail, savedPolicy));
  const changed = rulesChanged || hours !== savedHours || policyChanged;
  const cycles = [...new Set([1, 6, 12, 24, 72, 168, ...(savedHours > 0 ? [savedHours] : [])])].sort((a,b) => a-b);

  function changeRows(accounts: AccountPreference[]) {
    const order = [...new Set(accounts.filter(a => a.enabled).map(a => a.provider))];
    setDraft({ ...policy, order, accounts });
  }
  async function save() {
    if (hours !== savedHours && hours !== 0 && !window.confirm("服务运行时将自动检查并下载这位画师的作品，首次检查可能补全历史。确定启用？")) return;
    const ok = await submit("saveSync", {
      policy: policyChanged ? override : detail.subscription,
      hours: hours === savedHours ? undefined : hours,
      rules: rulesChanged ? {
        ...rules, includeTags: tags(rules.includeTags), excludeTags: tags(rules.excludeTags),
        maxItems: rules.maxItems === "" ? undefined : Number(rules.maxItems),
        includeVideos: rules.includeVideos === "inherit" ? undefined : rules.includeVideos === "true",
      } : undefined,
    });
    if (ok) {
      setDraft(undefined);
      setIntervalHours(undefined);
      setFields(undefined);
      setToast("同步设置已保存");
    }
  }
  async function bind(source: Binding, append: boolean) {
    if (!append && rows.some(a => a.provider === source.provider) &&
      !window.confirm("立即替换该站点已有的绑定账号？")) return false;
    const ok = await submit("setSource", { ...source, append, autoSubscribe: subscribe });
    if (ok) setToast("已绑定来源");
    return ok;
  }
  async function remove({ provider, tag }: Binding) {
    if (!window.confirm("立即移除 " + siteName(provider) + " · " + tag + " 的绑定？已入库作品将保留。" +
      (rows.length === 1 && person.subscribed ? "移除最后一个来源会停止订阅。" : ""))) return;
    if (await submit("setSource", { provider, tag, remove: true, unbind: true })) {
      if (rows.length === 1) setIntervalHours(undefined);
      setToast("已移除绑定");
    }
  }
  const invalid = rules.maxItems !== "" && (!Number.isInteger(Number(rules.maxItems)) || Number(rules.maxItems) < 0 || Number(rules.maxItems) > 100000);
  return <>
    <div className="creator-inspector-content sync-panel">
      <fieldset disabled={busy}>
        <section className="inspector-card">
          <div className="inspector-card-title"><strong>同步控制</strong>
            <button className="sync-history" onClick={onHistory}>同步记录<ChevronRight size={14}/></button>
          </div>
          <div className="sync-actions">{actions}</div>
          <label>同步周期<select title={!person.subscribed ? "订阅画师后可设置自动同步周期" : undefined} disabled={!person.subscribed || !person.provider} value={hours} onChange={e => setIntervalHours(Number(e.target.value))}>
            <option value={-1}>跟随默认周期</option><option value={0}>仅手动同步</option>
            {cycles.map(n => <option key={n} value={n}>每 {n} 小时同步</option>)}
          </select></label>
          <label>新作品处理<select value={policy.review ? "review" : "auto"} onChange={e => setDraft({ ...policy, review: e.target.value === "review" })}>
            <option value="auto">自动入库</option><option value="review">先审核再入库</option>
          </select></label>
          {person.syncError && <p role="alert">{person.syncError}</p>}
        </section>
        <section className="inspector-card">
          <div className="inspector-card-title"><strong>同步来源与优先级</strong>
            <select aria-label="下载策略" value={policy.mode} onChange={e => setDraft({ ...policy, mode: e.target.value === "all" ? "all" : "priority" })}>
              <option value="priority">按优先级</option><option value="all">全部同步</option>
            </select>
          </div>
          <small>{policy.mode === "priority" ? "按顺序从启用站下载，不可用时自动回退下一站" : "检查全部启用来源，合并同图版本"}</small>
          <AccountRows rows={rows} change={changeRows} remove={remove}/>
          <AddSource busy={busy} subscribe={subscribe} bind={bind}/>
        </section>
        <details className="inspector-card">
          <summary><strong>高级规则与转换</strong><span>{custom ? "已自定义 " + custom + " 项" : "默认"}</span><ChevronDown size={16}/></summary>
          <div className="sync-ratings">允许分级
            {["g","s","q","e"].map(r => {
              const active = rules.ratings.includes(r);
              return <button key={r} aria-pressed={active} onClick={() => setFields({ ...rules,
                ratings: active ? rules.ratings.filter(item => item !== r) : [...rules.ratings, r] })}>{r.toUpperCase()}</button>;
            })}
          </div>
          <label>包含标签<input value={rules.includeTags} placeholder="逗号分隔" onChange={e => setFields({ ...rules, includeTags: e.target.value })}/></label>
          <label>排除标签<input value={rules.excludeTags} placeholder="逗号分隔" onChange={e => setFields({ ...rules, excludeTags: e.target.value })}/></label>
          <div className="sync-fields">
            <label>起始日期<input type="date" value={rules.initialAfter} onChange={e => setFields({ ...rules, initialAfter: e.target.value })}/></label>
            <label>每批上限<input type="number" min={0} max={100000} placeholder="跟随图库" title="0 表示不限制" value={rules.maxItems} onChange={e => setFields({ ...rules, maxItems: e.target.value })}/></label>
          </div>
          {invalid && <p role="alert">每批上限应为 0 到 100000 的整数</p>}
          <label>视频处理<select value={rules.includeVideos} onChange={e => setFields({ ...rules, includeVideos: e.target.value })}>
            <option value="inherit">跟随图库</option><option value="false">仅下载图片</option><option value="true">同时下载视频</option>
          </select></label>
          <label>图片转换<select value={rules.convert} onChange={e => setFields({ ...rules, convert: e.target.value })}>
            <option value="inherit">跟随图库</option><option value="">不转换</option><option value="avif">追加 AVIF 副本</option><option value="webp">追加 WebP 副本</option>
          </select></label>
        </details>
      </fieldset>
    </div>
    <footer className="creator-inspector-footer sync-footer">
      {message ? <p role="alert">{message}</p> : toast && <p role="status">{toast}</p>}
      <button className="inspector-text-action" disabled={busy} onClick={() => {
        setDraft(null); setFields(defaults); setIntervalHours(-1);
      }}>恢复全局默认</button>
      <button className="profile-primary" disabled={busy || !changed || invalid} onClick={save}>保存更改</button>
    </footer>
  </>;
}
