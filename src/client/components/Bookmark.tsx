import { useEffect, useState } from "react";
import { ExternalLink, Globe, PlayCircle } from "lucide-react";
import { videoSource, type BookmarkInfo } from "../../server/links";
import { api } from "../api";

interface Props { id: string; name: string; sourceUrl?: string }

export function Bookmark({ id, name, sourceUrl }: Props) {
  const base = "/api/admin/bookmarks/" + encodeURIComponent(id);
  const [info, setInfo] = useState<BookmarkInfo | null>();
  const [playing, setPlaying] = useState(false);
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void api<BookmarkInfo | null>(base + ".json", { signal: controller.signal })
      .then(setInfo).catch(() => { if (!controller.signal.aborted) setInfo(null); });
    return () => controller.abort();
  }, [base]);
  const original = sourceUrl || info?.url || "";
  const url = URL.canParse(original) ? new URL(original) : null;
  const page = info?.url === url?.href ? info : null;
  const player = page ? page.player : info !== undefined && url ? videoSource(url)?.player : undefined;
  const cover = page?.cover && !broken && <img className="is-loaded" src={base + ".webp"} alt="" draggable={false} onError={() => setBroken(true)} />;
  const site = page?.site || url?.hostname;
  if (sourceUrl === undefined) return <>
    {cover || <div className="file-placeholder">{player ? <PlayCircle size={34} /> : <Globe size={34} />}<strong>{name}</strong></div>}
    <span className="media-type-badge">{player ? "视频" : "网页"}{site && " · " + site}</span>
  </>;
  return <div className="inspector-thumb-card">
    {playing && player ? <iframe title={name} src={player} allowFullScreen referrerPolicy="strict-origin-when-cross-origin"
      sandbox="allow-scripts allow-same-origin allow-presentation" style={{ width: "100%", aspectRatio: "16/9", border: 0 }} /> : cover}
    <div className="inspector-thumb-title" title={name}>{name}</div>
    <p>{[site, page?.author].filter(Boolean).join(" · ")}</p>
    <div className="inspector-section-head">
      {player && <button className="inspector-mini-save" onClick={() => setPlaying(!playing)}>{playing ? "关闭播放器" : "播放视频"}</button>}
      {url && /^https?:$/.test(url.protocol) && <a href={url.href} target="_blank" rel="noopener noreferrer">打开原页 <ExternalLink size={12} /></a>}
    </div>
  </div>;
}
