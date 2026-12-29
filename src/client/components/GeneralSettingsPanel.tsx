import { SavedContext } from "../settings-save";
import { Segment } from "./SettingControls";
import { useContext, useEffect, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { api } from "../api";
import type { ChromeHideMode } from "../chrome-layout";
import { handleRadioGroupKeyDown } from "../radio-group";
import { THEME_PRESETS } from "../theme";
import type { ColorMode, Theme, ThemePresetId, ThemeTransitionOrigin } from "../theme";
import { UI_SCALE_OPTIONS } from "../ui-preferences";
import type { UiScale } from "../ui-preferences";

interface AutostartResponse {
  supported: boolean;
  enabled: boolean;
}

interface GeneralSettingsPanelProps {
  theme: Theme;
  colorMode: ColorMode;
  onColorModeChange: (mode: ColorMode, origin?: ThemeTransitionOrigin) => void;
  themePreset: ThemePresetId;
  onThemePresetChange: (preset: ThemePresetId, origin?: ThemeTransitionOrigin) => void;
  uiScale: UiScale;
  onUiScaleChange: (scale: UiScale) => void;
  showSidebarCounts: boolean;
  onShowSidebarCountsChange: (show: boolean) => void;
  chromeHideMode: ChromeHideMode;
  onChromeHideModeChange: (mode: ChromeHideMode) => void;
  isAdmin: boolean;
}

const COLOR_MODE_CARDS: readonly { value: ColorMode; label: string }[] = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];

function ColorModePreview({ mode }: { mode: ColorMode }) {
  const renderScene = (variant: "light" | "dark") => (
    <div className={`cm-scene is-${variant}`} aria-hidden="true">
      <div className="cm-sidebar">
        <span className="cm-pill-top" />
        <span className="cm-line" />
        <span className="cm-line is-short" />
        <span className="cm-line" />
      </div>
      <div className="cm-stage">
        <span className="cm-chip" />
        <div className="cm-lines">
          <span className="cm-bar is-wide" />
          <span className="cm-bar is-mid" />
        </div>
        <div className="cm-card">
          <span className="cm-dot-row"><i className="is-a" /><b /></span>
          <span className="cm-dot-row"><i className="is-b" /><b /></span>
          <span className="cm-dot-row"><i className="is-c" /><b /></span>
        </div>
        <div className="cm-input">
          <span />
          <i />
        </div>
      </div>
    </div>
  );

  if (mode === "system") {
    return (
      <div className="cm-preview is-system">
        {renderScene("dark")}
        <div className="cm-split-light">{renderScene("light")}</div>
      </div>
    );
  }
  return <div className="cm-preview">{renderScene(mode)}</div>;
}

export function GeneralSettingsPanel({
  theme,
  colorMode,
  onColorModeChange,
  themePreset,
  onThemePresetChange,
  uiScale,
  onUiScaleChange,
  showSidebarCounts,
  onShowSidebarCountsChange,
  chromeHideMode,
  onChromeHideModeChange,
  isAdmin,
}: GeneralSettingsPanelProps) {
  const saved = useContext(SavedContext);
  const [autostart, setAutostart] = useState<AutostartResponse | null>(null);
  const [autostartLoadFailed, setAutostartLoadFailed] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [autostartError, setAutostartError] = useState("");

  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    void api<AutostartResponse>("/api/admin/autostart", { headers: { "X-Raven-Admin": "1" } })
      .then((response) => {
        if (!cancelled) {
          setAutostart(response);
          setAutostartLoadFailed(false);
          setAutostartError("");
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setAutostart(null);
          setAutostartLoadFailed(true);
          setAutostartError(error instanceof Error ? error.message : "无法读取开机自启动状态");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isAdmin]);

  const toggleAutostart = async (): Promise<void> => {
    if (!isAdmin || !autostart?.supported || autostartBusy) return;
    const next = !autostart.enabled;
    setAutostartBusy(true);
    setAutostartError("");
    try {
      const response = await api<AutostartResponse>("/api/admin/autostart", {
        method: "PUT",
        headers: { "X-Raven-Admin": "1" },
        body: JSON.stringify({ enabled: next }),
      });
      setAutostart(response);
      saved();
    } catch (error) {
      setAutostartError(error instanceof Error ? error.message : "更新开机自启动失败");
    } finally {
      setAutostartBusy(false);
    }
  };

  const autostartDescription = !isAdmin
    ? "仅管理员可修改当前设备的开机自动启动"
    : autostartLoadFailed
      ? "未能读取开机自动启动状态，请确认服务连接正常"
      : autostart === null
        ? "正在读取系统启动项状态…"
        : !autostart.supported
          ? "当前运行环境不支持开机自动启动"
          : "登录系统时自动启动 Raven（仅限本机修改）";

  return (
    <div className="general-settings-panel">
      <section className="settings-section-block">
        <h2 className="settings-section-heading">配色模式</h2>
        <div className="color-mode-grid" role="radiogroup" aria-label="配色模式">
          {COLOR_MODE_CARDS.map((card, index) => {
            const selected = colorMode === card.value;
            return (
              <button
                key={card.value} aria-label={card.label}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                className={`color-mode-card${selected ? " is-selected" : ""}`}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  onColorModeChange(card.value, { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
                }}
                onKeyDown={(event) => handleRadioGroupKeyDown(event, COLOR_MODE_CARDS, index, onColorModeChange)}
              >
                <ColorModePreview mode={card.value} />
                <span className="color-mode-label">{card.label}</span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="settings-section-block">
        <h2 className="settings-section-heading">主题</h2>
        <div className="theme-preset-grid" role="radiogroup" aria-label="主题">
          {THEME_PRESETS.map((preset, index) => {
            const selected = themePreset === preset.id;
            return (
              <button
                key={preset.id} aria-label={preset.name}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                className={`theme-preset-card${selected ? " is-selected" : ""}`}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  onThemePresetChange(preset.id, { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
                }}
                onKeyDown={(event) => handleRadioGroupKeyDown(event, THEME_PRESETS.map((item) => ({ value: item.id })), index, onThemePresetChange)}
              >
                <div className="theme-preset-orbs" aria-hidden="true">
                  <span
                    className={`theme-orb${selected && theme === "light" ? " is-active-mode" : selected ? " is-selected-pair" : ""}`}
                    style={{ background: preset.lightOrb }}
                  >
                    {selected && (
                      <span className="theme-orb-badge">
                        <Sun size={10} strokeWidth={2.2} />
                      </span>
                    )}
                  </span>
                  <span
                    className={`theme-orb${selected && theme === "dark" ? " is-active-mode" : selected ? " is-selected-pair" : ""}`}
                    style={{ background: preset.darkOrb }}
                  >
                    {selected && (
                      <span className="theme-orb-badge">
                        <Moon size={10} strokeWidth={2.2} />
                      </span>
                    )}
                  </span>
                </div>
                <span className="theme-preset-name">{preset.name}</span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="settings-section-block">
        <h2 className="settings-section-heading">界面显示</h2>
        <div className="settings-card settings-row-list">
          <div className="settings-row">
            <div className="settings-row-copy">
              <strong>UI 缩放比例</strong>
              <p>按比例调整界面文字、图标与控件尺寸</p>
            </div>
            <div className="pref-scales">
              <Segment label="UI 缩放比例" value={uiScale} options={[[90,"90%"],[100,"100%"],[110,"110%"],[125,"125%"]]} onChange={onUiScaleChange}/>
              <details><summary>{[90,100,110,125].includes(uiScale) ? "更多" : uiScale + "%"}</summary>
                <Segment label="更多缩放比例" value={uiScale} options={UI_SCALE_OPTIONS.filter(n => ![90,100,110,125].includes(n)).map(n => [n,n+"%"] as const)} onChange={onUiScaleChange}/>
              </details>
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-copy">
              <strong>顶部栏与侧边栏隐藏方式</strong>
              <p>宽屏支持隐藏左边栏与顶部栏，移动端支持隐藏顶部栏（自动隐藏时向上滚动或轻点顶边呼出）</p>
            </div>
            <Segment label="顶部栏与侧边栏隐藏方式" value={chromeHideMode} options={[["button","手动隐藏"],["auto","自动隐藏"]]} onChange={onChromeHideModeChange}/>
          </div>

          <div className="settings-row">
            <div className="settings-row-copy">
              <strong>在侧栏显示图片数量</strong>
              <p>在左侧文件夹树中显示每个文件夹包含的图片数量</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={showSidebarCounts}
              aria-label="在侧栏显示图片数量"
              className={`settings-switch${showSidebarCounts ? " is-checked" : ""}`}
              onClick={() => onShowSidebarCountsChange(!showSidebarCounts)}
            >
              <span className="settings-switch-thumb" aria-hidden="true" />
            </button>
          </div>
        </div>
      </section>

      <section className="settings-section-block">
        <h2 className="settings-section-heading">启动项</h2>
        <div className="settings-card settings-row-list">
          <div className="settings-row">
            <div className="settings-row-copy">
              <strong>开机自动启动</strong>
              <p>{autostartDescription}</p>
              {autostartError && <p className="settings-row-error" role="alert">{autostartError}</p>}
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(autostart?.enabled)}
              aria-label="开机自动启动"
              disabled={!isAdmin || !autostart?.supported || autostartBusy}
              className={`settings-switch${autostart?.enabled ? " is-checked" : ""}`}
              onClick={() => void toggleAutostart()}
            >
              <span className="settings-switch-thumb" aria-hidden="true" />
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
