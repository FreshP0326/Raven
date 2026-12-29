import { useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { useShakeOnChange } from "../motion";

export function PasswordRecovery({ leave }: { leave: (saved: boolean) => void }) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [show, setShow] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const shaking = useShakeOnChange(error);
  const manage = window.ravenDesktop?.maintenance;
  const verifyLabel = window.ravenDesktop?.platform === "win32"
    ? "验证 Windows 身份"
    : window.ravenDesktop?.platform === "darwin"
      ? "验证 macOS 身份"
      : "验证系统身份";
  const invalid = password.trim().length < 8 || password.length > 128 || /['\r\n]/.test(password);
  const mismatch = password !== confirmation;
  return <form className="login-form recovery" onSubmit={async event => {
    event.preventDefault();
    if (!manage || busy || (token && (invalid || mismatch))) return;
    setBusy(true);
    setError("");
    try {
      const result = token ? await manage("reset", password, token) : await manage("verify");
      if (result.ok) return leave(true);
      setToken(result.token ?? "");
      setError(result.error ?? "");
    } catch {
      setError("无法连接桌面服务，请重新验证");
      setToken("");
    } finally {
      setBusy(false);
      setPassword("");
      setConfirmation("");
      setShow(false);
    }
  }}>
    <h2>重设管理员口令</h2>
    <p className="login-copy">{manage ? "重设后管理员和访客需要重新登录。图库、索引和站点账号会保留。" : "请在运行 Raven 的电脑上打开桌面端，在登录页选择“忘记管理员口令”，验证本机系统身份。"}</p>
    {token && <div style={{ display: "contents" }}>
      <p style={{ animation: "content-fade-in var(--duration-base) var(--ease-out) both" }}>请在两分钟内完成。口令为 8 至 128 个字符，不能含单引号或换行。</p>
      <label htmlFor="new-admin">新口令</label>
      <div className={`password-field${shaking ? " is-shaking" : ""}`}>
        <input id="new-admin" autoFocus autoComplete="new-password" type={show ? "text" : "password"} value={password} maxLength={128} onChange={e => setPassword(e.target.value)}/>
        <button type="button" aria-label={show ? "隐藏口令" : "显示口令"} onClick={() => setShow(!show)}>{show ? <EyeOff size={17}/> : <Eye size={17}/>}</button>
      </div>
      <label htmlFor="repeat-admin">再次输入</label>
      <div className={`password-field${shaking ? " is-shaking" : ""}`}><input id="repeat-admin" autoComplete="new-password" type={show ? "text" : "password"} value={confirmation} maxLength={128} onChange={e => setConfirmation(e.target.value)}/></div>
      <span role="status">{password && invalid ? "请检查口令长度和字符" : confirmation && mismatch ? "两次输入不一致" : ""}</span>
    </div>}
    {error && <p role="alert" className="form-error">{error}</p>}
    <div className="maintenance-actions">
      {manage && <button type="submit" autoFocus className="security-button is-primary" disabled={busy || (!!token && (invalid || mismatch))}>{busy ? "请稍候…" : token ? "保存并返回登录" : verifyLabel}</button>}
      <button type="button" disabled={busy} className="help-link" onClick={() => leave(false)}>{token ? "取消重设" : "返回登录"}</button>
    </div>
  </form>;
}
