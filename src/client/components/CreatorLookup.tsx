import { SITE_REGISTRY, siteDomains } from "../site-registry";
import { SiteLogo } from "./SiteLogo";
import { useEffect, useRef, useState, type RefObject } from "react";
import { Archive, Check, ChevronDown, ChevronRight, Link2, RefreshCw, Search, X } from "lucide-react";
import {
  isUnsupportedSyncUrl, parseCreatorHomepageUrl, sites, UNSUPPORTED_SYNC_MESSAGE,
  type ArtistMatch, type HomepageMatches, type ParsedCreatorHomepage,
} from "../../server/subscription";
import { api } from "../api";

function siteName(home: ParsedCreatorHomepage) {
  return SITE_REGISTRY.find(site => site.id === home.gallerySite)?.name ?? sites[home.provider];
}

type Choice = { intent: "archive" | "direct" } | ({ intent: "matched" } & ArtistMatch);
type Props = {
  input: RefObject<HTMLInputElement | null>;
  value: string;
  profileId: string;
  busy: boolean;
  onChange: (value: string) => void;
  onSearch: () => void;
  onArchive: () => void;
  onAdd: (choice: Choice) => void;
};

export function CreatorLookup({ input, value, profileId, busy, onChange, onSearch, onArchive, onAdd }: Props) {
  const raw = value.trim();
  const home = parseCreatorHomepageUrl(raw);
  const work = !home && URL.canParse(raw) ? new URL(raw) : undefined;
  const workSite = work?.protocol === "https:" && work.pathname !== "/" && !work.username && !work.password
    ? SITE_REGISTRY.find(({ id }) => id !== "mastodon" && id !== "misskey" &&
      siteDomains[id].split(" ").includes(work.hostname.replace(/^www\./, "")))?.id
    : undefined;
  const [expanded, setExpanded] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  function showCandidates() {
    setExpanded(true);
    list.current?.focus();
  }
  return <>
    <form className="sc-tools" onSubmit={event => {
      event.preventDefault();
      if (busy || !raw) return;
      if (home) showCandidates();
      else onSearch();
    }}>
      <div className="sc-lookup">
        {home ? <Link2 size={17} /> : <Search size={17} />}
        <input ref={input} disabled={busy} aria-label="画师名称或主页" value={value}
          onChange={event => { setExpanded(false); onChange(event.target.value); }}
          placeholder="输入画师名或粘贴主页链接" />
        {home && <span className="sc-recognized"><Check size={14} />{siteName(home)} 主页</span>}
        {value && <button type="button" className="sc-icon" disabled={busy} aria-label="清空" onClick={() => {
          setExpanded(false);
          onChange("");
          input.current?.focus();
        }}><X size={17} /></button>}
      </div>
      {home ? <button className="sc-view" disabled={busy} aria-expanded={expanded}><Search size={16} />查看匹配候选</button>
        : <button className="sc-primary" disabled={busy || !raw}>查找画师</button>}
    </form>
    {home ? <HomepageCard key={profileId + raw} {...{ home, raw, profileId, busy, onAdd, expanded, list, showCandidates }} />
      : <div className="sc-hint">
        {workSite ? <><small>作品链接可测试下载，订阅请粘贴创作者主页。</small><SyncProbe key={raw} site={workSite} raw={raw} busy={busy}/></>
          : isUnsupportedSyncUrl(raw) ? <small role="alert">{UNSUPPORTED_SYNC_MESSAGE}</small>
          : <small>输入画师名查找候选，或粘贴主页链接自动匹配图站</small>}
        <button className="sc-link" disabled={busy || !raw} onClick={onArchive}>仅建本地归档</button>
      </div>}
  </>;
}

function SyncProbe({ site, raw, busy }: { site: string; raw: string; busy: boolean }) {
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState("");
  async function testSync() {
    if (testing) return;
    setTesting(true);
    setTestResult("");
    const start = performance.now();
    try {
      await api("/api/admin/site-accounts/verify-site-download", {
        method: "POST", headers: { "X-Raven-Admin": "1" },
        body: JSON.stringify({ site, url: raw }),
      });
      setTestResult("已下载并清理 1 个文件");
    } catch (error) {
      setTestResult(error instanceof Error ? error.message : "测试失败，请稍后重试");
    } finally {
      const elapsed = Math.round(performance.now() - start);
      setTestResult(message => message + " · " + elapsed.toLocaleString() + " ms");
      setTesting(false);
    }
  }
  return <>
    <button type="button" className="sc-link" disabled={busy || testing}
      title="临时下载 1 个文件，测试后自动清理" onClick={() => void testSync()}>{testing ? "测试中…" : "测试同步"}</button>
    {testResult && <small role="status" style={{ fontVariantNumeric: "tabular-nums" }}>{testResult}</small>}
  </>;
}

function HomepageCard({ home, raw, profileId, busy, onAdd, expanded, list, showCandidates }:
  Pick<Props, "profileId" | "busy" | "onAdd"> & {
    home: ParsedCreatorHomepage;
    raw: string;
    expanded: boolean;
    list: RefObject<HTMLDivElement | null>;
    showCandidates: () => void;
  }) {
  const [result, setResult] = useState<HomepageMatches>();
  const [attempt, setAttempt] = useState(0);
  const menu = useRef<HTMLDetailsElement>(null);
  const site = siteName(home);
  const direct = home.provider === "gelbooru" || home.provider === "danbooru";
  useEffect(() => {
    if (direct) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(() => {
      api<HomepageMatches>("/api/admin/creator-sync", {
        method: "POST", signal, headers: { "x-raven-admin": "1" },
        body: JSON.stringify({ action: "matchHomepage", profileId, homepage: raw }),
      }).then(data => {
        if (!signal.aborted) setResult(data);
      }).catch(() => {
        if (!signal.aborted) setResult({ candidates: [], preferred: null, warning: "图站匹配失败" });
      });
    }, 350);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [raw, profileId, direct, attempt]);
  useEffect(() => { if (expanded) list.current?.focus(); }, [expanded, list]);

  const pending = !direct && !result;
  const match = result?.preferred;
  const candidates = result?.candidates ?? [];
  const status = direct ? "将直接按图站链接同步"
    : pending ? "正在匹配 Danbooru / Gelbooru 关联画师…"
    : match ? "已匹配 " + sites[match.provider] + "（默认优先按图站下载）"
    : candidates.length ? "未匹配到已启用的图站，可手动选择候选"
    : result?.warning ? "可直接按主页订阅"
    : "未匹配到 Danbooru / Gelbooru，将直接按 " + site + " 主页同步";
  function choose(choice: Choice) {
    if (menu.current) menu.current.open = false;
    onAdd(choice);
  }
  return <>
    <div className="sc-recognition">
      <div className="sc-identity">
        <span className="sc-platform" aria-label={site}><SiteLogo site={home.gallerySite ?? home.provider} /></span>
        <div>
          <strong>{home.label}</strong>
          <div className="sc-hint" aria-live="polite">
            <small>{status}</small>
            <SyncProbe site={home.gallerySite ?? home.provider} raw={raw} busy={busy} />
            {!!candidates.length && <button className="sc-link" onClick={showCandidates}>
              查看全部候选 ({candidates.length}) <ChevronRight size={14} />
            </button>}
            {result?.warning && <><small>{result.warning}</small><button className="sc-link" disabled={busy}
              onClick={() => { setResult(undefined); setAttempt(a => a + 1); }}>重试</button></>}
          </div>
        </div>
      </div>
      <div className="sc-intents">
        <button className="sc-primary" disabled={busy || pending}
          onClick={() => choose(match ? { intent: "matched", ...match } : { intent: "direct" })}>
          {pending || match ? "按匹配图站订阅" : "按 " + site + " 主页订阅"}
        </button>
        <details className="sc-methods" ref={menu}>
          <summary>其他方式 <ChevronDown size={15} /></summary>
          <div>
            {(pending || match) && <button disabled={busy} onClick={() => choose({ intent: "direct" })}>
              <RefreshCw size={17} /><span>按当前 {site} 链接同步<small>直接以粘贴的链接作为主同步源，不使用图站替代</small></span>
            </button>}
            <button disabled={busy} onClick={() => choose({ intent: "archive" })}>
              <Archive size={17} /><span>仅建本地归档<small>暂不订阅更新，后续可在创作者页面随时单独设置同步</small></span>
            </button>
          </div>
        </details>
      </div>
    </div>
    {expanded && <div ref={list} tabIndex={-1} className="sc-matches" aria-label="匹配候选">
      {candidates.length ? candidates.map(candidate =>
        <div key={candidate.provider + candidate.tag}>
          <span>{sites[candidate.provider]} · {candidate.tag}</span>
          <button disabled={busy} onClick={() => choose({ intent: "matched", ...candidate })}>按此图站订阅</button>
        </div>) : <small>{pending ? status : result?.warning ?? "暂无其他匹配候选"}</small>}
    </div>}
  </>;
}
