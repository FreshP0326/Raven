import { FormEvent, useEffect, useState } from "react";
import { OfflineHelp } from "./OfflineHelp";
import { PasswordRecovery } from "./PasswordRecovery";
import { RavenMark } from "./RavenMark";
import { ArrowRight, LoaderCircle } from "lucide-react";
import { api } from "../api";
import { useShakeOnChange } from "../motion";

interface LoginProps {
  onAuthenticated: () => void;
}

export function Login({ onAuthenticated }: LoginProps) {
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [firstRunSetup, setFirstRunSetup] = useState<boolean | null>(window.ravenDesktop ? null : false);
  const [error, setError] = useState("");
  const [recover, setRecover] = useState(false);
  const [saved, setSaved] = useState(false);
  const [loading, setLoading] = useState(false);
  const shaking = useShakeOnChange(error);

  useEffect(() => {
    if (!window.ravenDesktop) return;
    let active = true;
    void api<{ required: boolean }>("/api/auth/first-run", { cache: "no-store" })
      .then((result) => {
        if (active) setFirstRunSetup(result.required);
      })
      .catch(() => { if (active) setFirstRunSetup(false); });
    return () => {
      active = false;
    };
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setLoading(true);
    setError("");
    try {
      if (firstRunSetup) {
        await api<{ ok: boolean }>("/api/auth/first-run/complete", {
          method: "POST",
          headers: { "X-Raven-Admin": "1" },
          body: JSON.stringify({ password, confirmation }),
        });
      } else {
        await api<{ ok: boolean }>("/api/auth/login", { method: "POST", body: JSON.stringify({ password }) });
      }
      onAuthenticated();
    } catch (caught) {
      setError(caught instanceof TypeError
        ? "暂时无法连接服务，请在系统托盘选择“重新启动服务”后重试。"
        : caught instanceof Error ? caught.message : "无法登录");
    } finally {
      setLoading(false);
    }
  };

  if (firstRunSetup === null) return <main className="login-shell">正在读取登录设置…</main>;
  return (
    <main className="login-shell">
      <section className="login-panel" aria-label="Raven 登录">
        <RavenMark />
        {recover ? <div key="recover" style={{ animation: "content-fade-in var(--duration-base) var(--ease-out) both" }}><PasswordRecovery leave={success => { setRecover(false); setSaved(success); }}/></div> : <div key={firstRunSetup ? "setup" : "login"} style={{ display: "contents" }}>
        <div>
          <p className="eyebrow">Raven</p>
          <h1 id="login-title">{firstRunSetup ? "设置访问口令" : "进入素材库"}</h1>
          <p className="login-copy">
            {firstRunSetup ? "口令仅保存在本机。请输入 8 至 128 个字符，不能包含单引号或换行。" : "输入管理员或游客访问口令。"}
          </p>
        </div>
        <form onSubmit={submit} className="login-form">
          <label htmlFor="password">{firstRunSetup ? "新访问口令" : "访问口令"}</label>
          <div className={`password-field${shaking ? " is-shaking" : ""}`}>
            <input
              id="password"
              type="password"
              autoFocus
              autoComplete={firstRunSetup ? "new-password" : "current-password"}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="••••••••"
            />
            {!firstRunSetup && <button type="submit" disabled={loading || !password} aria-label="登录">
              {loading ? <LoaderCircle size={18} className="spin" /> : <ArrowRight size={18} />}
            </button>}
          </div>
          {firstRunSetup && (
            <>
              <label htmlFor="password-confirmation">再次输入</label>
              <div className={`password-field${shaking ? " is-shaking" : ""}`}>
              <input
                id="password-confirmation"
                type="password"
                autoComplete="new-password"
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
                placeholder="再次输入访问口令"
              />
              <button type="submit" disabled={loading || !password || !confirmation} aria-label="设置口令并进入">
                {loading ? <LoaderCircle size={18} className="spin" /> : <ArrowRight size={18} />}
              </button>
              </div>
            </>
          )}
          {error && <p className="form-error" role="alert">{error}</p>}
        </form>
        {saved && <p role="status">口令已更新，请使用新口令登录。</p>}
        </div>}
        <div className="maintenance-actions">
          {!recover && !firstRunSetup && <button type="button" className="help-link" disabled={loading} onClick={() => {
            setPassword(""); setError(""); setRecover(true);
          }}>忘记管理员口令</button>}
          <OfflineHelp chapter={recover ? "password" : undefined}/>
        </div>
      </section>
      <p className="login-footnote">管理员完整访问 · 游客仅限授权文件夹</p>
      <p className="login-recovery-note">登录会话独立保存，服务重启后仍可继续使用。</p>
    </main>
  );
}
