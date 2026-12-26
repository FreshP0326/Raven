import { useEffect, useState } from "react";
import { Cable } from "lucide-react";
import { api } from "../api";
import type { ServerPortConfigResponse } from "../types";

const endpoint = "/api/admin/server/port";
const headers = { "X-Raven-Admin": "1" };

export function ServerPortSettings({ disabled, runAction }: {
  disabled: boolean;
  runAction: (name: string, task: () => Promise<{ message?: string }>) => Promise<void>;
}) {
  const [portConfig, setPortConfig] = useState<ServerPortConfigResponse | null>(null);
  const [portInput, setPortInput] = useState("");
  const [portFeedback, setPortFeedback] = useState<{ kind: "info" | "error"; text: string; newUrl?: string } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void api<ServerPortConfigResponse>(endpoint, { headers, signal: controller.signal }).then(config => {
      setPortConfig(config);
      setPortInput(String(config.configuredPort));
    }).catch(() => { /* Port settings are unavailable on some servers. */ });
    return () => controller.abort();
  }, []);

  function save(restartNow: boolean) {
    setPortFeedback(null);
    void runAction(restartNow ? "save-restart-server-port" : "save-server-port", async () => {
      try {
        const result = await api<Pick<ServerPortConfigResponse, "configuredPort" | "restartRequired"> & {
          message: string; localUrl: string; scheduled: boolean;
        }>(endpoint, { method: "POST", headers, body: JSON.stringify({ port: Number(portInput), restartNow }) });
        setPortConfig(prev => prev && { ...prev, configuredPort: result.configuredPort, restartRequired: result.restartRequired });
        let newUrl: string | undefined;
        if (result.scheduled) {
          const url = new URL(window.location.href);
          url.port = String(result.configuredPort);
          newUrl = window.location.port && /^(localhost|[0-9.]+|\[::1\])$/.test(url.hostname)
            ? url.origin + url.pathname : result.localUrl;
        }
        setPortFeedback({ kind: "info", text: result.message, newUrl });
        return result;
      } catch (err) {
        setPortFeedback({ kind: "error", text: err instanceof Error ? err.message : "修改服务端口失败" });
        throw err;
      }
    });
  }

  if (!portConfig) return null;
  return (
    <section className="settings-card index-card index-port" aria-labelledby="index-port">
      <h2 id="index-port">
        <Cable size={16} />
        服务端口
        <code className="index-chip">
          监听中 {portConfig.host}:{portConfig.activePort}
        </code>
      </h2>
      {portConfig.restartRequired && <p>重启后使用 {portConfig.configuredPort}</p>}
      <div className="library-path-control is-port">
        <input
          type="number"
          min={portConfig.minPort}
          max={portConfig.maxPort}
          value={portInput}
          onChange={(event) => setPortInput(event.target.value)}
          placeholder={`端口 (${portConfig.minPort}-${portConfig.maxPort})`}
          aria-label="服务监听端口"
        />
        <div className="index-actions">
          {[4177, 8177, 14177].map((preset) => (
            <button
              key={preset}
              className="index-preset"
              type="button"
              disabled={disabled}
              onClick={() => setPortInput(String(preset))}
            >
              {preset}
            </button>
          ))}
          <button
            type="button"
            disabled={!portInput.trim() || disabled}
            onClick={() => save(false)}
          >
            仅保存
          </button>
          {portConfig.canAutoRestart && (
            <button
              type="button"
              className="index-primary"
              disabled={!portInput.trim() || Number(portInput) === portConfig.activePort || disabled}
              onClick={() => save(true)}
            >
              保存并重启
            </button>
          )}
        </div>
      </div>
      {portConfig.publicUrl && (
        <small title={portConfig.publicUrl}>
          已配置公网地址。修改端口后，请同步更新 Cloudflare Tunnel 或反向代理。
        </small>
      )}
      {portFeedback && (
        <div
          className={`index-manager-alert ${portFeedback.kind === "error" ? "is-error" : "is-info"}`}
          style={{ marginTop: "8px" }}
        >
          <span>
            {portFeedback.text}
            {portFeedback.newUrl ? (
              <>
                {" "}
                <a href={portFeedback.newUrl} style={{ textDecoration: "underline" }}>
                  打开新地址 ({portFeedback.newUrl})
                </a>
              </>
            ) : null}
          </span>
        </div>
      )}
    </section>
  );
}
