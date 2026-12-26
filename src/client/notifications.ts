export type NotificationEventKey = "import" | "move" | "trash" | "rename" | "error";

export interface NotificationEventSetting {
  sound: boolean;
  popup: boolean;
}

export interface NotificationPreferences {
  soundEnabled: boolean;
  popupEnabled: boolean;
  events: Record<NotificationEventKey, NotificationEventSetting>;
}

export interface NotificationEventMeta {
  key: NotificationEventKey;
  label: string;
  description: string;
}

export const NOTIFICATION_EVENTS: readonly NotificationEventMeta[] = [
  {
    key: "import",
    label: "导入素材",
    description: "文件或文件夹批量导入完成时提示",
  },
  {
    key: "move",
    label: "移动素材与文件夹",
    description: "拖拽或通过对话框移动素材、调整文件夹层级后提示",
  },
  {
    key: "trash",
    label: "移入回收站与删除",
    description: "素材移入回收站或删除文件夹完成后提示",
  },
  {
    key: "rename",
    label: "重命名文件夹",
    description: "左栏重命名文件夹保存成功后提示",
  },
  {
    key: "error",
    label: "操作失败与警告",
    description: "移动、重命名、回收站或同步出错时提示",
  },
] as const;

export const NOTIFICATION_PREFERENCES_STORAGE_KEY = "raven-notifications-prefs";

export function createDefaultNotificationPreferences(): NotificationPreferences {
  return {
    soundEnabled: true,
    popupEnabled: true,
    events: {
      import: { sound: true, popup: true },
      move: { sound: true, popup: true },
      trash: { sound: true, popup: true },
      rename: { sound: true, popup: true },
      error: { sound: true, popup: true },
    },
  };
}

export function normalizeNotificationPreferences(raw: unknown): NotificationPreferences {
  const defaults = createDefaultNotificationPreferences();
  if (!raw || typeof raw !== "object") return defaults;
  const record = raw as Record<string, unknown>;
  const soundEnabled = typeof record.soundEnabled === "boolean" ? record.soundEnabled : defaults.soundEnabled;
  const popupEnabled = typeof record.popupEnabled === "boolean" ? record.popupEnabled : defaults.popupEnabled;
  const rawEvents = record.events && typeof record.events === "object"
    ? (record.events as Record<string, unknown>)
    : {};

  const events = { ...defaults.events };
  for (const { key } of NOTIFICATION_EVENTS) {
    const entry = rawEvents[key];
    if (entry && typeof entry === "object") {
      const entryRecord = entry as Record<string, unknown>;
      events[key] = {
        sound: typeof entryRecord.sound === "boolean" ? entryRecord.sound : defaults.events[key].sound,
        popup: typeof entryRecord.popup === "boolean" ? entryRecord.popup : defaults.events[key].popup,
      };
    }
  }
  return { soundEnabled, popupEnabled, events };
}

export function readNotificationPreferences(): NotificationPreferences {
  try {
    const raw = localStorage.getItem(NOTIFICATION_PREFERENCES_STORAGE_KEY);
    return raw ? normalizeNotificationPreferences(JSON.parse(raw)) : createDefaultNotificationPreferences();
  } catch {
    return createDefaultNotificationPreferences();
  }
}

export function writeNotificationPreferences(prefs: NotificationPreferences): void {
  try {
    localStorage.setItem(NOTIFICATION_PREFERENCES_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage errors when browser storage is restricted.
  }
}

export function shouldPlayNotificationSound(
  prefs: NotificationPreferences,
  event: NotificationEventKey,
): boolean {
  return prefs.soundEnabled && prefs.events[event].sound;
}

export function shouldShowNotificationPopup(
  prefs: NotificationPreferences,
  event: NotificationEventKey,
): boolean {
  return prefs.popupEnabled && prefs.events[event].popup;
}

let sharedAudioContext: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioContext || sharedAudioContext.state === "closed") {
    sharedAudioContext = new AudioCtx();
  }
  if (sharedAudioContext.state === "suspended") {
    void sharedAudioContext.resume().catch(() => undefined);
  }
  return sharedAudioContext;
}

interface ToneStep {
  frequency: number;
  startOffset: number;
  duration: number;
  gain: number;
  type: OscillatorType;
}

const EVENT_TONES: Record<NotificationEventKey, readonly ToneStep[]> = {
  import: [
    { frequency: 523.25, startOffset: 0, duration: 0.11, gain: 0.08, type: "sine" },
    { frequency: 659.25, startOffset: 0.08, duration: 0.12, gain: 0.08, type: "sine" },
    { frequency: 783.99, startOffset: 0.16, duration: 0.18, gain: 0.09, type: "triangle" },
  ],
  move: [
    { frequency: 587.33, startOffset: 0, duration: 0.08, gain: 0.075, type: "sine" },
    { frequency: 880, startOffset: 0.06, duration: 0.13, gain: 0.075, type: "sine" },
  ],
  trash: [
    { frequency: 392, startOffset: 0, duration: 0.09, gain: 0.08, type: "triangle" },
    { frequency: 293.66, startOffset: 0.07, duration: 0.14, gain: 0.07, type: "sine" },
  ],
  rename: [
    { frequency: 698.46, startOffset: 0, duration: 0.11, gain: 0.075, type: "sine" },
  ],
  error: [
    { frequency: 246.94, startOffset: 0, duration: 0.12, gain: 0.09, type: "triangle" },
    { frequency: 196, startOffset: 0.11, duration: 0.18, gain: 0.09, type: "triangle" },
  ],
};

function scheduleTones(ctx: AudioContext, event: NotificationEventKey): void {
  const baseTime = ctx.currentTime + 0.01;
  for (const step of EVENT_TONES[event]) {
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();
    osc.type = step.type;
    osc.frequency.setValueAtTime(step.frequency, baseTime + step.startOffset);
    amp.gain.setValueAtTime(0.0001, baseTime + step.startOffset);
    amp.gain.exponentialRampToValueAtTime(step.gain, baseTime + step.startOffset + 0.015);
    amp.gain.exponentialRampToValueAtTime(0.0001, baseTime + step.startOffset + step.duration);
    osc.connect(amp);
    amp.connect(ctx.destination);
    osc.start(baseTime + step.startOffset);
    osc.stop(baseTime + step.startOffset + step.duration + 0.02);
  }
}

/** Synthesizes a subtle, non-intrusive UI chime using Web Audio API. */
export function playNotificationSound(event: NotificationEventKey): void {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    if (ctx.state === "suspended") {
      void ctx.resume().then(() => scheduleTones(ctx, event)).catch(() => undefined);
    } else {
      scheduleTones(ctx, event);
    }
  } catch {
    // Audio playback may be blocked before user interaction; fail silently.
  }
}
