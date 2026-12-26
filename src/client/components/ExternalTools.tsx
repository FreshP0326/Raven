import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, ArrowUpRight, FolderOpen, RefreshCw } from "lucide-react";
import type { ToolId, ToolStatus } from "./DesktopWindowFrame";
import { OfflineHelp } from "./OfflineHelp";

const isWindows = window.ravenDesktop?.platform === "win32";
const osName = window.ravenDesktop?.platform === "darwin" ? "macOS" : window.ravenDesktop?.platform === "linux" ? "Linux" : "Windows";
const tools = {
  gallery: { name: "gallery-dl", file: isWindows ? "gallery-dl.exe" : "gallery-dl", usage: "部分画师订阅与站点下载", url: "https://github.com/mikf/gallery-dl/releases" },
  ffmpeg: { name: "FFmpeg", file: isWindows ? "ffmpeg.exe" : "ffmpeg", usage: "视频缩略图与部分图片预览", url: "https://ffmpeg.org/download.html" },
  "7zip": { name: "7-Zip", file: isWindows ? "7z.exe 或 7zz.exe" : "7z 或 7zz", usage: "RAR、7z 等归档预览", url: "https://www.7-zip.org/download.html" },
} satisfies Record<ToolId, object>;

export interface ToolTask { title: string; back: () => void; retry: () => Promise<void> }

export function ExternalTools({ task, onCount }: { task?: ToolTask; onCount: (n: number) => void }) {
  const manage = window.ravenDesktop?.maintenance;
  const [rows, setRows] = useState<ToolStatus[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const check = useCallback(async (id?: ToolId) => {
    if (!manage) return;
    setBusy(id || "inspect");
    setError("");
    setNotice("");
    try {
      const result = id ? await manage("choose", id) : await manage("inspect");
      if (result.error) setError(result.error);
      if (result.tools) {
        setRows(result.tools);
        onCount(result.tools.filter(t => !t.available).length);
        if (id) setNotice(tools[id].name + " 已通过检测并保存");
      }
    } catch { setError("无法连接桌面服务，请重试"); }
    finally { setBusy(""); }
  }, [manage, onCount]);
  useEffect(() => {
    const timer = setTimeout(() => void check(), 0);
    return () => clearTimeout(timer);
  }, [check]);
  async function retry() {
    if (!task || busy) return;
    setBusy("retry");
    setError("");
    try { await task.retry(); }
    catch (e) { setError(e instanceof Error ? e.message : "重试失败，请返回同步记录确认任务状态"); }
    finally { setBusy(""); }
  }
  if (!manage) return <div className="settings-section-block tool-panel">
    <h2 className="settings-section-heading">在服务电脑上配置</h2>
    <p>使用 Raven 桌面端登录管理员账号，打开“设置 › 外部工具”，选择可信的程序并检测。网页端无法选择本机程序。</p>
    {Object.values(tools).map(t => <div className="settings-row" key={t.name}><div className="settings-row-copy"><strong>{t.name}</strong><p>{t.usage} · {t.file}</p></div></div>)}
    <OfflineHelp chapter="tools" label="查看安装说明"/>
  </div>;
  const missing = rows.filter(t => !t.available).length;
  return <div className="tool-panel settings-section-block">
    {task && <div className="tool-bar"><button className="help-link" onClick={task.back} disabled={!!busy}><ArrowLeft size={15}/>返回同步记录</button><span>同步失败 · {task.title}</span></div>}
    <div className="tool-bar">
      <strong>{rows.length ? rows.length - missing + " 项可用 · " + missing + " 项未就绪" : "组件检测"}</strong>
      <button className="security-button" disabled={!!busy} onClick={() => void check()}><RefreshCw size={14}/>重新检测全部</button>
    </div>
    <div role="status">{busy ? busy === "retry" ? "正在重试…" : busy === "inspect" ? "正在检测…" : "请选择可信的程序，选择后将运行版本检测。" : notice}</div>
    {error && <p role="alert" className="settings-row-error">{error}</p>}
    {[...rows].sort((a,b) => Number(a.available) - Number(b.available)).map(t => {
      const meta = tools[t.id];
      const selected = task && t.id === "gallery";
      return <section key={t.id} className="settings-card">
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>{meta.name} <span className={t.available ? "tool-good" : "tool-warn"}>{t.available ? "可用" : "未就绪"}</span></strong>
            <p>{meta.usage}{!t.available && "暂不可用"}</p>
            {t.available && <p className="tool-path" title={t.path}>v{t.version?.match(/\d+(?:\.\d+)+/)?.[0] ?? t.version} · {t.path || "系统 PATH"}</p>}
          </div>
          {t.available ? <button disabled={!!busy} className="security-button" onClick={() => void check(t.id)}>更改路径</button> :
            <OfflineHelp chapter="tools" label="安装说明"/>}
        </div>
        {!t.available && <>
          <div className="tool-step"><b>01 下载程序</b><span>下载 {osName} 版并解压或安装到固定位置。</span><a className="security-button" href={meta.url} target="_blank" rel="noopener noreferrer">官方下载<ArrowUpRight size={14}/></a></div>
          <div className="tool-step"><b>02 选择程序</b><span>{meta.file} · 仅选择可信程序</span><button className="security-button is-primary" disabled={!!busy} onClick={() => void check(t.id)}><FolderOpen size={14}/>选择程序…</button></div>
          <div className="tool-step"><b>03 检测版本</b><span>选择后自动检测，通过才保存。</span><button className="security-button" disabled={!!busy} onClick={() => void check()}>重新检测</button></div>
        </>}
        {selected && <div className="tool-bar tool-return"><span>仅重试「{task.title}」</span><button disabled={!t.available || !!busy} className="security-button is-primary" onClick={() => void retry()}>返回并重试</button></div>}
      </section>;
    })}
  </div>;
}
