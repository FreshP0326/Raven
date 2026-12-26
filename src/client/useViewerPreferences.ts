import { useCallback, useEffect, useRef, useState } from "react";
import { readShortcutBindings, writeShortcutBindings } from "./shortcuts";
import {
  applyUiScale,
  readControlPreferences,
  readPreviewPreferences,
  readShowSidebarCounts,
  readSidebarDoubleClickAction,
  readUiScale,
  writeControlPreferences,
  writePreviewPreferences,
  writeShowSidebarCounts,
  writeSidebarDoubleClickAction,
  writeUiScale,
} from "./ui-preferences";
import type { ControlPreferences, PreviewPreferences, SidebarDoubleClickAction, UiScale } from "./ui-preferences";
import type { ShortcutBinding } from "./shortcuts";
import {
  playNotificationSound,
  readNotificationPreferences,
  shouldPlayNotificationSound,
  shouldShowNotificationPopup,
  writeNotificationPreferences,
} from "./notifications";
import type { NotificationEventKey, NotificationPreferences } from "./notifications";
import {
  readThumbnailBackground,
  readThumbnailWidth,
  writeThumbnailBackground,
  writeThumbnailWidth,
} from "./thumbnail-preferences";
import type { ThumbnailWidth } from "../server/thumbnail-size";
import { installAutoHideScrollbars } from "./scrollbar";

interface AppToast {
  kind: "success" | "error";
  message: string;
}

export function useViewerPreferences() {
  const [toast, setToast] = useState<AppToast | null>(null);
  const [uiScale, setUiScale] = useState<UiScale>(() => readUiScale());
  const [showSidebarCounts, setShowSidebarCounts] = useState<boolean>(() => readShowSidebarCounts());
  const [sidebarDoubleClickAction, setSidebarDoubleClickAction] = useState<SidebarDoubleClickAction>(() =>
    readSidebarDoubleClickAction(),
  );
  const [controls, setControls] = useState<ControlPreferences>(() => readControlPreferences());
  const [thumbnailWidth, setThumbnailWidth] = useState<ThumbnailWidth | null>(readThumbnailWidth);
  const [thumbnailBackground, setThumbnailBackground] = useState(readThumbnailBackground);
  const [previewPrefs, setPreviewPrefs] = useState<PreviewPreferences>(() => readPreviewPreferences());
  const [shortcutBindings, setShortcutBindings] = useState<ShortcutBinding[]>(() => readShortcutBindings());
  const [notificationPrefs, setNotificationPrefs] = useState<NotificationPreferences>(() =>
    readNotificationPreferences(),
  );
  const notificationPrefsRef = useRef(notificationPrefs);
  notificationPrefsRef.current = notificationPrefs;
  const prefsMountedRef = useRef(false);
  useEffect(() => installAutoHideScrollbars(), []);
  useEffect(() => {
    applyUiScale(uiScale);
    if (prefsMountedRef.current) writeUiScale(uiScale);
  }, [uiScale]);
  useEffect(() => {
    if (prefsMountedRef.current) writeShowSidebarCounts(showSidebarCounts);
  }, [showSidebarCounts]);
  useEffect(() => {
    if (prefsMountedRef.current) writeSidebarDoubleClickAction(sidebarDoubleClickAction);
  }, [sidebarDoubleClickAction]);
  useEffect(() => {
    if (prefsMountedRef.current) writeControlPreferences(controls);
  }, [controls]);
  useEffect(() => {
    if (prefsMountedRef.current) writePreviewPreferences(previewPrefs);
  }, [previewPrefs]);
  useEffect(() => {
    if (prefsMountedRef.current) writeShortcutBindings(shortcutBindings);
  }, [shortcutBindings]);
  useEffect(() => {
    if (prefsMountedRef.current) writeNotificationPreferences(notificationPrefs);
  }, [notificationPrefs]);
  useEffect(() => {
    prefsMountedRef.current = true;
  }, []);

  const notify = useCallback((event: NotificationEventKey, kind: AppToast["kind"], message: string) => {
    const prefs = notificationPrefsRef.current;
    if (shouldPlayNotificationSound(prefs, event)) {
      playNotificationSound(event);
    }
    if (kind === "error" || shouldShowNotificationPopup(prefs, event)) {
      setToast({ kind, message });
    }
  }, []);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4_500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  return {
    uiScale, setUiScale, showSidebarCounts, setShowSidebarCounts,
    sidebarDoubleClickAction, setSidebarDoubleClickAction, controls, setControls,
    thumbnailWidth, thumbnailBackground, previewPrefs, setPreviewPrefs,
    shortcutBindings, setShortcutBindings, notificationPrefs, setNotificationPrefs,
    toast, setToast, notify,
    onThumbnailWidthChange: (width: ThumbnailWidth) => {
      setThumbnailWidth(width);
      writeThumbnailWidth(width);
    },
    onThumbnailBackgroundChange: (background: typeof thumbnailBackground) => {
      setThumbnailBackground(background);
      writeThumbnailBackground(background);
    },
  };
}
