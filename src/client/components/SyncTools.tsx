import { useState } from "react";
import { api } from "../api";
import { Row } from "./SettingControls";

type Diagnostics = {
  version: string | null;
  customExecutable: boolean;
  node: string;
  platform: string;
  proxyCount: number;
  customHostCount: number;
  tagValidation: boolean;
  plans: number;
  failed: number;
};

export function SyncTools({profileId, disabled = false, onTools}: {
  profileId: string;
  disabled?: boolean;
  onTools?: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [report, setReport] = useState<Diagnostics>();
  async function run() {
    if (pending || disabled) return;
    setPending(true);
    setError("");
    setReport(undefined);
    try {
      setReport(await api<Diagnostics>("/api/admin/creators", {
        method: "POST", headers: {"x-raven-admin": "1"},
        body: JSON.stringify({profileId, action: "diagnostics"}),
      }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "检查失败");
    } finally {
      setPending(false);
    }
  }

  const action = <button type="button" className="security-button" disabled={pending || disabled} onClick={() => void run()}>
    {pending ? "检查中…" : onTools ? "检查" : "检查环境"}
  </button>;
  return <>
    {onTools ? <Row label="检查同步环境" hint="检查下载工具、代理和同步计划。">{action}</Row> : action}
    {error && <p role="alert" className="settings-row-error">{error}</p>}
    {report && <div className="sync-report" role="status">
      <dl>
        <dt>gallery-dl</dt><dd>{report.version ?? "不可用"} · {report.customExecutable ? "指定路径" : "系统 PATH"}</dd>
        <dt>运行环境</dt><dd>Node {report.node} · Gelbooru 验证{report.tagValidation ? "已配置" : "未配置"}</dd>
        <dt>网络</dt><dd>代理 {report.proxyCount} 个 · 允许域名 {report.customHostCount} 个</dd>
        <dt>同步</dt><dd>计划 {report.plans} 项 · 失败 {report.failed} 项</dd>
      </dl>
      {!report.version && <p>依赖 gallery-dl 的订阅和下载将暂停，本地浏览不受影响。</p>}
      <div className="sync-actions">
        <a className="sync-link" download="creator-diagnostics.json"
          href={"data:application/json;charset=utf-8," + encodeURIComponent(JSON.stringify(report, null, 2))}>导出环境报告</a>
        {!report.version && onTools && <button className="sync-link" onClick={onTools}>前往外部工具 →</button>}
      </div>
    </div>}
  </>;
}
