import { Volume2 } from "lucide-react";
import { NOTIFICATION_EVENTS, playNotificationSound } from "../notifications";
import type { NotificationEventKey, NotificationPreferences } from "../notifications";

interface NotificationsSettingsPanelProps {
  notifications: NotificationPreferences;
  onChange: (next: NotificationPreferences) => void;
}

export function NotificationsSettingsPanel({
  notifications,
  onChange,
}: NotificationsSettingsPanelProps) {
  const toggleMaster = (key: "soundEnabled" | "popupEnabled"): void => {
    onChange({ ...notifications, [key]: !notifications[key] });
  };

  const toggleEvent = (eventKey: NotificationEventKey, channel: "sound" | "popup"): void => {
    const current = notifications.events[eventKey];
    onChange({
      ...notifications,
      events: {
        ...notifications.events,
        [eventKey]: {
          ...current,
          [channel]: !current[channel],
        },
      },
    });
  };

  return (
    <div className="notifications-settings-panel">
      <section className="settings-section-block">
        <h2 className="settings-section-heading">总开关</h2>
        <div className="settings-card settings-row-list">
          <div className="settings-row">
            <div className="settings-row-copy">
              <strong>提示音效</strong>
              <p>在导入、移动、回收站等操作完成或出错时播放柔和提示音</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={notifications.soundEnabled}
              aria-label="开启提示音效"
              className={`settings-switch${notifications.soundEnabled ? " is-checked" : ""}`}
              onClick={() => toggleMaster("soundEnabled")}
            >
              <span className="settings-switch-thumb" aria-hidden="true" />
            </button>
          </div>

          <div className="settings-row">
            <div className="settings-row-copy">
              <strong>弹出通知</strong>
              <p>在应用底部显示悬浮通知横幅以反馈操作结果</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={notifications.popupEnabled}
              aria-label="开启弹出通知"
              className={`settings-switch${notifications.popupEnabled ? " is-checked" : ""}`}
              onClick={() => toggleMaster("popupEnabled")}
            >
              <span className="settings-switch-thumb" aria-hidden="true" />
            </button>
          </div>
        </div>
      </section>

      <section className="settings-section-block">
        <h2 className="settings-section-heading">操作通知</h2>
        <div className="settings-card notifications-matrix-card">
          <div className="notifications-matrix-head" aria-hidden="true">
            <span>操作</span>
            <span>音效</span>
            <span>弹出通知</span>
            <span>试听</span>
          </div>

          {NOTIFICATION_EVENTS.map((item) => {
            const setting = notifications.events[item.key];
            const soundEffective = notifications.soundEnabled && setting.sound;
            const popupEffective = notifications.popupEnabled && setting.popup;
            return (
              <div key={item.key} className="notifications-matrix-row">
                <div className="settings-row-copy">
                  <strong>{item.label}</strong>
                  <p>{item.description}</p>
                </div>

                <div className="notifications-matrix-cell">
                  <span className="notifications-mobile-label">音效</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={soundEffective}
                    aria-label={`${item.label} 音效`}
                    disabled={!notifications.soundEnabled}
                    className={`settings-switch${soundEffective ? " is-checked" : ""}`}
                    onClick={() => toggleEvent(item.key, "sound")}
                  >
                    <span className="settings-switch-thumb" aria-hidden="true" />
                  </button>
                </div>

                <div className="notifications-matrix-cell">
                  <span className="notifications-mobile-label">弹出通知</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={popupEffective}
                    aria-label={`${item.label} 弹出通知`}
                    disabled={!notifications.popupEnabled}
                    className={`settings-switch${popupEffective ? " is-checked" : ""}`}
                    onClick={() => toggleEvent(item.key, "popup")}
                  >
                    <span className="settings-switch-thumb" aria-hidden="true" />
                  </button>
                </div>

                <div className="notifications-matrix-cell">
                  <button
                    type="button"
                    className="notifications-preview-btn"
                    onClick={() => playNotificationSound(item.key)}
                    aria-label={`试听 ${item.label} 音效`}
                    title="试听音效"
                  >
                    <Volume2 size={14} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
