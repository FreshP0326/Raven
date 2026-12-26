import { SavedContext } from "../settings-save";
import { Segment, Slider } from "./SettingControls";
import { useContext, useEffect, useState } from "react";
import { fetchSimilaritySettings, saveSimilaritySettings, startSimilarityScan } from "../api";
import type { SimilarityCleanupMode, SimilarityCleanupSettings } from "../../server/similarity-cleanup";

const percent = (value: number): string => `${value.toFixed(value % 1 === 0 ? 0 : 2)}%`;

export function SimilaritySettingsPanel() {
  const saved = useContext(SavedContext);
  const [settings, setSettings] = useState<SimilarityCleanupSettings | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    let disposed = false;
    void fetchSimilaritySettings().then((value) => { if (!disposed) setSettings(value); }).catch((reason: unknown) => { if (!disposed) setError(reason instanceof Error ? reason.message : "无法读取相似度设置"); });
    return () => { disposed = true; };
  }, []);

  const update = async (patch: Partial<SimilarityCleanupSettings>): Promise<void> => {
    if (!settings || saving) return;
    setSaving(true); setError("");
    try { setSettings(await saveSimilaritySettings(patch)); saved(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "无法保存相似度设置"); }
    finally { setSaving(false); }
  };

  const setMode = (mode: SimilarityCleanupMode): void => { void update({ mode }); };
  const startAll = async (): Promise<void> => {
    if (!settings || starting) return;
    if (settings.mode === "automatic" && !window.confirm(`将按 ${percent(settings.automaticThreshold)} 阈值检查全部画师文件夹，并把每组非代表图移入 Eagle 回收站。评分素材会保护。继续？`)) return;
    setStarting(true); setError("");
    try { await startSimilarityScan({ mode: settings.mode, threshold: settings.mode === "automatic" ? settings.automaticThreshold : settings.manualThreshold }); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "无法开始相似度检查"); }
    finally { setStarting(false); }
  };

  if (!settings) return <section className="similarity-settings settings-section-block"><h2 className="settings-section-heading">相似度清理</h2><p>{error || "正在读取相似度设置…"}</p></section>;
  return <div className="similarity-settings">
    <section className="settings-section-block">
      <h2 className="settings-section-heading">相似度清理</h2>
      <p className="settings-section-description">按画师文件夹分别比较图片。pHash 只生成候选组，清理结果会进入回收站。</p>
      {error && <p className="settings-row-error" role="alert">{error}</p>}
      <div className="settings-card">
        <div className="settings-row"><div><strong>清理方式</strong><p>手动清理会等待复核。自动清理使用更保守的阈值。</p></div><Segment label="清理方式" disabled={saving} options={[["manual","手动清理"],["automatic","自动清理"]]} value={settings.mode} onChange={setMode}/></div>
        {(["manualThreshold","automaticThreshold"] as const).map(key => {
          const manual = key === "manualThreshold";
          const label = manual ? "手动清理阈值" : "自动清理阈值";
          return <div className="settings-row" key={key}>
            <div><strong>{label}</strong><p>{manual ? "默认 85%。越低会产生更多候选，需要人工确认。" : "默认 92%。只在同一画师文件夹内比较。"}</p></div>
            <Slider label={label} min={80} max={100} step={1/64} value={settings[key]} format={percent}
              disabled={saving || starting} save={value => void update({[key]:value})}/>
          </div>;
        })}
      </div>
      <div className="settings-card pref-action">
        <div className="settings-row"><div><strong>检查全部画师文件夹</strong><p>立即开始一次检查，进度会显示在导入进度提示附近。自动模式会在确认后移入回收站。</p></div><button type="button" className="pref-primary" disabled={starting || saving} onClick={() => void startAll()}>{starting ? "正在开始…" : "立即检查"}</button></div>
      </div>
    </section>
  </div>;
}
