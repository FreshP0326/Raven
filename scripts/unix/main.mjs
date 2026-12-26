// @ts-check
import { app, dialog } from "electron";
import { join } from "node:path";
import { loadSettings } from "./settings.mjs";

try {
  const home = loadSettings();
  app.setPath("userData", join(home, "desktop"));
  await import("../raven-desktop.mjs");
} catch (error) {
  dialog.showErrorBox("Raven 启动失败", String(error));
  app.exit(1);
}
