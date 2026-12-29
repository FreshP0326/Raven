import "./share-landing.css";
import { FormEvent, useEffect, useState } from "react";
import { ArrowRight, Eye, EyeOff, LoaderCircle, Lock } from "lucide-react";
import { api } from "../api";
import { useShakeOnChange } from "../motion";

interface ShareInfo {
  name: string;
  requiresPassword: boolean;
  expiresAt: number | null;
}

interface ShareLandingProps {
  token: string;
  onAuthenticated: () => void;
}

function formatShareExpiry(timestamp: number): string {
  const date = new Date(timestamp);
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  return `有效期至 ${yyyy}/${mm}/${dd} ${hh}:${min}`;
}

export function ShareLanding({ token, onAuthenticated }: ShareLandingProps) {
  const [info, setInfo] = useState<ShareInfo | null>(null);
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const shaking = useShakeOnChange(error);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    void api<ShareInfo>(`/api/share/${encodeURIComponent(token)}`, { cache: "no-store" })
      .then((result) => {
        if (cancelled) return;
        setInfo(result);
        setLoading(false);
      })
      .catch((caught) => {
        if (cancelled) return;
        setError(caught instanceof Error ? caught.message : "分享链接不可用或已失效");
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const enterShare = async (event?: FormEvent) => {
    event?.preventDefault();
    if (submitting || !info) return;
    if (info.requiresPassword && !password) {
      setError("请输入访问口令");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      await api<{ ok: boolean }>(`/api/share/${encodeURIComponent(token)}/session`, {
        method: "POST",
        body: JSON.stringify(info.requiresPassword ? { password } : {}),
      });
      onAuthenticated();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "无法进入分享");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="share-landing-shell">
      <section className="share-landing-card" aria-labelledby="share-title">
        <div className="share-landing-head">
          <div className="share-landing-emblem" aria-hidden="true">
            <Lock size={20} strokeWidth={1.8} />
          </div>
          <h1 id="share-title" className="share-landing-title">
            {loading ? "正在打开分享…" : info ? info.name : "分享不可用"}
          </h1>
          {info && (
            <span className="share-landing-expiry">
              {info.expiresAt ? formatShareExpiry(info.expiresAt) : "永久有效"}
            </span>
          )}
          {info && !info.requiresPassword && (
            <p className="share-landing-desc">仅限浏览分享范围内的文件夹与素材。</p>
          )}
        </div>

        {!loading && info && (
          <form onSubmit={(event) => void enterShare(event)} className="share-landing-form">
            {info.requiresPassword && (
              <div className="share-landing-field">
                <label htmlFor="share-password">访问口令</label>
                <div className={`share-landing-input-wrap${shaking ? " is-shaking" : ""}`}>
                  <input
                    id="share-password"
                    type={showPassword ? "text" : "password"}
                    autoFocus
                    autoComplete="current-password"
                    value={password}
                    onChange={(event) => {
                      setPassword(event.target.value);
                      if (error) setError("");
                    }}
                    placeholder="请输入访问口令"
                  />
                  <button
                    type="button"
                    className="share-landing-eye"
                    aria-label={showPassword ? "隐藏口令" : "显示口令"}
                    aria-pressed={showPassword}
                    onClick={() => setShowPassword((prev) => !prev)}
                  >
                    {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
                {error && <p className="share-landing-error" role="alert">{error}</p>}
              </div>
            )}

            <button
              type="submit"
              className="security-button is-primary share-landing-submit"
              disabled={submitting || (info.requiresPassword && !password)}
            >
              {submitting ? <><LoaderCircle size={15} className="spin" aria-hidden="true" /><span>正在进入…</span></> : (
                <>
                  <span>进入预览</span>
                  <ArrowRight size={15} aria-hidden="true" />
                </>
              )}
            </button>
          </form>
        )}

        {(!info || !info.requiresPassword) && error && (
          <p className="share-landing-error" role="alert" style={{ textAlign: "center" }}>{error}</p>
        )}

        <p className="share-landing-footnote">只读分享访问 · 未授权内容不可见</p>
      </section>
    </main>
  );
}
