// @ts-check
import { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, shell } from "electron";
import { classifyDesktopWindowOpen, classifyMediaWindowNavigation } from "./raven-desktop-links.mjs";
import { registerMaintenance } from "./raven-maintenance.mjs";
import { needsBuild } from "./needs-build.mjs";
import { execFile } from "node:child_process";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { getServiceConfig, isViewerProcess, startService, stopOwnedService } from "./raven-service.mjs";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

/** @type {InstanceType<typeof BrowserWindow> | null} */
let mainWindow = null;
/** @type {Set<InstanceType<typeof BrowserWindow>>} */
const mediaWindows = new Set();
/** @type {InstanceType<typeof Tray> | null} */
let tray = null;
/** @type {ReturnType<typeof import("./raven-service.mjs").getServiceConfig> | null} */
let serviceConfig = null;
/** @type {import("node:child_process").ChildProcess|null} */
let ownedChild = null;
registerMaintenance(() => ({ window: mainWindow, url: serviceConfig?.localUrl, child: ownedChild }));
let startup = Promise.resolve();
let shuttingDown = false;
let stopStartedService = false;
let hideToTrayOnClose = process.platform === "win32" || process.platform === "darwin";

const launchMs = Number(process.env.RAVEN_LAUNCH_MS) || Math.round(globalThis.performance.timeOrigin);
const seen = new Set();
/** @param {string} stage */
function markStartup(stage) {
  if (seen.has(stage)) return;
  seen.add(stage);
  const { dataDir } = getServiceConfig();
  const line = JSON.stringify({ launchMs, pid: process.pid, stage, elapsedMs: Date.now() - launchMs });
  void mkdir(dataDir, { recursive: true }).then(() =>
    appendFile(join(dataDir, "startup.jsonl"), line + "\n")
  ).catch(error => console.warn("Startup log unavailable", error));
}

app.setName("Raven");
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showWindow();
    if (mainWindow && !mainWindow.webContents.isLoadingMainFrame()) openBrowser();
  });
  app.on("activate", () => showWindow());
  app.on("window-all-closed", () => {
    if (!hideToTrayOnClose) app.quit();
  });
  startup = startDesktop().catch((error) => {
    dialog.showErrorBox("Raven 启动失败", error instanceof Error ? error.message : String(error));
    app.exit(1);
  });
}

function setupApplicationMenu() {
  if (process.platform === "darwin") {
    /** @type {Electron.MenuItemConstructorOptions[]} */
    const template = [
      {
        label: app.name,
        submenu: [
          { role: "about" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: "编辑",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
        ],
      },
      {
        label: "窗口",
        submenu: [
          { role: "minimize" },
          { role: "zoom" },
          { role: "close" },
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    return;
  }
  Menu.setApplicationMenu(null);
}

async function hasLinuxTray() {
  if (process.env.RAVEN_LINUX_TRAY === "1") return true;
  try {
    const { stdout } = await promisify(execFile)(
      "gdbus",
      [
        "call",
        "--session",
        "--dest",
        "org.freedesktop.DBus",
        "--object-path",
        "/org/freedesktop/DBus",
        "--method",
        "org.freedesktop.DBus.NameHasOwner",
        "org.kde.StatusNotifierWatcher",
      ],
      { timeout: 600 },
    );
    return stdout.includes("true");
  } catch {
    return false;
  }
}

function openBrowser() {
  if (!serviceConfig) return;
  openWebLink(serviceConfig.localUrl);
}

/** @param {string} url */
function openWebLink(url) {
  const target = URL.parse(url);
  if (!target || !["https:", "http:"].includes(target.protocol) || target.username || target.password) return;
  void shell.openExternal(url).catch(() => dialog.showErrorBox("无法打开默认浏览器", url));
}

/** @param {string} url @param {Electron.Session} session */
function openMediaWindow(url, session) {
  const viewer = new BrowserWindow({
    width: 1120,
    height: 820,
    minWidth: 420,
    minHeight: 320,
    title: "Raven",
    icon: fileURLToPath(new URL("./splash/raven.png", import.meta.url)),
    show: false,
    backgroundColor: "#111111",
    autoHideMenuBar: true,
    webPreferences: {
      session,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (process.platform !== "darwin") viewer.setMenuBarVisibility(false);
  mediaWindows.add(viewer);
  viewer.on("closed", () => { mediaWindows.delete(viewer); });

  const contents = viewer.webContents;
  contents.setWindowOpenHandler(({ url: childUrl }) => {
    const nav = classifyMediaWindowNavigation(childUrl, url, serviceConfig?.localUrl);
    if (nav.action === "external") openWebLink(nav.url);
    return { action: "deny" };
  });
  /** @param {Electron.Event<{url: string; isMainFrame: boolean}>} event */
  function guardNavigation(event) {
    if (!event.isMainFrame) return;
    const nav = classifyMediaWindowNavigation(event.url, url, serviceConfig?.localUrl);
    if (nav.action === "allow") return;
    event.preventDefault();
    if (nav.action === "external") openWebLink(nav.url);
  }
  contents.on("will-navigate", guardNavigation);
  contents.on("will-redirect", guardNavigation);
  contents.on("before-input-event", (event, input) => {
    const closeModifier = process.platform === "darwin"
      ? input.meta && !input.control
      : input.control && !input.meta;
    if (
      input.type === "keyDown" &&
      closeModifier &&
      !input.alt &&
      !input.shift &&
      (input.key.toLowerCase() === "w" || input.code === "KeyW")
    ) {
      event.preventDefault();
      viewer.close();
    }
  });

  const showViewer = () => {
    if (!viewer.isDestroyed() && !viewer.isVisible()) viewer.show();
  };
  let finished = false;
  contents.once("did-finish-load", () => {
    finished = true;
    showViewer();
  });
  viewer.once("ready-to-show", showViewer);
  void viewer.loadURL(url).catch((error) => {
    if (viewer.isDestroyed()) return;
    mediaWindows.delete(viewer);
    viewer.destroy();
    if (!finished && error && typeof error === "object" && "code" in error && error.code === "ERR_ABORTED") {
      return;
    }
    dialog.showErrorBox("无法打开素材", error instanceof Error ? error.message : String(error));
  });
}

/** @param {Electron.WebContents} contents */
function routeWebLinks(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    const decision = classifyDesktopWindowOpen(url, serviceConfig?.localUrl);
    if (decision.action === "download") {
      // Keep authenticated downloads in the desktop session.
      contents.downloadURL(decision.url);
    } else if (decision.action === "media-window") {
      // Keep authenticated original/preview windows inside the desktop session without preload access.
      openMediaWindow(decision.url, contents.session);
    } else if (decision.action === "external") {
      openWebLink(decision.url);
    }
    return { action: "deny" };
  });
  /** @param {Electron.Event<{url: string; isMainFrame: boolean}>} event */
  function navigate(event) {
    if (!event.isMainFrame) return;
    const target = URL.parse(event.url);
    if (serviceConfig && target?.protocol === "http:" && target.origin === new URL(serviceConfig.localUrl).origin) return;
    event.preventDefault();
    openWebLink(event.url);
  }
  contents.on("will-navigate", navigate);
  contents.on("will-redirect", navigate);
}

function showWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  try {
    const icon = nativeImage.createFromPath(fileURLToPath(new URL("./splash/raven.png", import.meta.url))).resize({width:16,height:16});
    tray = new Tray(icon);
    tray.setToolTip("Raven");
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "打开图库", click: showWindow },
      { type: "separator" },
      { label: "退出 Raven", click: () => app.quit() },
    ]));
    if (process.platform !== "darwin") tray.on("click", showWindow);
  } catch (error) {
    tray = null;
    console.warn("System tray unavailable", error);
  }
}

async function ensureBuild() {
  if (app.isPackaged) return;
  if (!needsBuild(process.argv.includes("--check-sources"))) {
    markStartup("build-reused");
    return;
  }
  markStartup("build-start");
  const run = promisify(execFile);
  if (process.platform === "win32") {
    await run("cmd.exe", ["/d", "/c", "pnpm build"], { windowsHide: true });
  } else {
    await run("pnpm", ["build"]);
  }
  markStartup("build-done");
}

async function launchService() {
  const nodePath = process.env.RAVEN_NODE_PATH || (process.platform === "win32" ? "node.exe" : "node");
  const started = await startService({ owner: "desktop", detached: true, nodePath });
  if (app.isPackaged && !started.startedByUs &&
      (!started.owner || !await isViewerProcess(started.owner.pid, started.config))) {
    throw new Error(`端口 ${started.config.port} 已被其他图库占用，请退出该服务或修改 ${process.env.RAVEN_CONFIG_PATH} 中的 PORT。`);
  }
  return started;
}

async function prepareService() {
  await ensureBuild();
  if (shuttingDown) return;
  markStartup("service-start");
  const started = await launchService();
  markStartup(started.startedByUs ? "service-ready" : "service-reused");
  serviceConfig = started.config;
  stopStartedService = started.startedByUs;
  if (started.startedByUs && started.child) watchOwnedService(started.child);
  return started.config;
}

async function startDesktop() {
  let serviceSettled = false;
  const pending = prepareService();
  // Observe failures even if the service exits before Electron is ready.
  void pending.then(
    () => { serviceSettled = true; },
    () => { serviceSettled = true; },
  );
  try {
    await app.whenReady();
    markStartup("electron-ready");
    setupApplicationMenu();
    const isMac = process.platform === "darwin";
    const window = new BrowserWindow({
      width: 1440,
      height: 920,
      minWidth: 760,
      minHeight: 560,
      title: "Raven",
      icon: fileURLToPath(new URL("./splash/raven.png", import.meta.url)),
      ...(isMac
        ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 14, y: 15 } }
        : { frame: false }),
      show: false,
      backgroundColor: "#000000",
      webPreferences: {
        preload: fileURLToPath(new URL("./raven-desktop-preload.cjs", import.meta.url)),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    mainWindow = window;
    routeWebLinks(window.webContents);
    window.webContents.on("console-message", ({ message }) => {
      const match = /^\[raven-startup\] (bootstrap|gallery|thumbnail)$/.exec(message);
      if (match) markStartup(match[1]);
    });
    const reportMaximized = () => window.webContents.send("raven:window-maximized-change", window.isMaximized());
    window.on("maximize", reportMaximized);
    window.on("unmaximize", reportMaximized);
    window.on("close", (event) => {
      if (!shuttingDown && hideToTrayOnClose) {
        event.preventDefault();
        window.hide();
      }
    });
    window.on("closed", () => { mainWindow = null; });
    createTray();
    if (!tray) hideToTrayOnClose = false;
    if (process.platform === "linux") {
      hideToTrayOnClose = Boolean(tray) && await hasLinuxTray();
    }
    // Skip the splash page when the service is already ready or settled.
    if (serviceSettled) {
      const config = await pending;
      if (shuttingDown || !config) return;
      window.once("ready-to-show", () => {
        if (!shuttingDown && !window.isDestroyed() && !window.isVisible()) window.show();
      });
      await window.loadURL(config.localUrl);
      if (!shuttingDown && !window.isDestroyed() && !window.isVisible()) window.show();
      markStartup("document-loaded");
    } else {
      // The gallery server may still be building. Paint a local page first.
      await window.loadFile(fileURLToPath(new URL("./splash/index.html", import.meta.url)));
      if (shuttingDown) return;
      window.show();
      markStartup("splash");
      const config = await pending;
      if (shuttingDown || !config) return;
      await window.loadURL(config.localUrl);
      markStartup("document-loaded");
    }

  } catch (error) {
    await pending.catch(() => {});
    tray?.destroy();
    tray = null;
    if (stopStartedService && serviceConfig) await stopOwnedService("desktop", serviceConfig);
    throw error;
  }
}

/** Restart only the service launched by this desktop process after a library switch. @param {import("node:child_process").ChildProcess} child */
function watchOwnedService(child) {
  ownedChild = child;
  child.once("exit", () => { if (ownedChild === child) ownedChild = null; });
  child.on("message", (message) => {
    if (!message || typeof message !== "object" || !("type" in message) || message.type !== "trash-library" ||
        !("path" in message) || typeof message.path !== "string" || !/\.(library|vault)$/i.test(message.path) ||
        !("id" in message) || typeof message.id !== "string") return;
    const { id, path } = message;
    /** @param {boolean} ok */
    const respond = (ok) => {
      if (child.connected) child.send({ type: "trash-library-result", id, ok }, () => {});
    };
    void shell.trashItem(path).then(() => respond(true), () => respond(false));
  });
  child.once("exit", (code) => {
    if (code !== 75 || shuttingDown) return;
    void (async () => {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
      if (shuttingDown) return;
      if (app.isPackaged) {
        if (process.platform === "win32") {
          const { loadSettings } = await import("./windows/settings.mjs");
          loadSettings();
        } else {
          const { loadSettings } = await import("./unix/settings.mjs");
          loadSettings();
        }
      } else {
        const { reloadEnvFile } = await import("./raven-service.mjs");
        await reloadEnvFile(process.env.RAVEN_CONFIG_PATH || undefined);
      }
      const restarted = await launchService();
      const moved = serviceConfig?.port !== restarted.config.port;
      serviceConfig = restarted.config;
      stopStartedService = restarted.startedByUs;
      if (restarted.startedByUs && restarted.child) watchOwnedService(restarted.child);
      if (moved && mainWindow) await mainWindow.loadURL(restarted.config.localUrl);
    })().catch((error) => {
      console.error("切换素材库后无法重新启动服务", error);
      if (mainWindow && !mainWindow.isDestroyed()) {
        void dialog.showMessageBox(mainWindow, {
          type: "error",
          title: "素材库切换失败",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });
  });
}

ipcMain.handle("raven:login-site", async (event, site) => {
  if (!mainWindow || !serviceConfig || event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame ||
      new URL(event.senderFrame.url).origin !== new URL(serviceConfig.localUrl).origin ||
      (site !== "pixiv" && site !== "x" && site !== "instagram" && site !== "pinterest" && site !== "behance")) return { saved: false, error: "请在 Raven 主窗口登录" };
  const { loginSite } = await import("./raven-site-login.mjs");
  return loginSite(mainWindow, serviceConfig.localUrl, site);
});

ipcMain.handle("raven:copy-originals", async (event, ids, image, asJpg) => {
  if (!mainWindow || !serviceConfig || event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame ||
      new URL(event.senderFrame.url).origin !== new URL(serviceConfig.localUrl).origin) return { error: "请在画廊主窗口复制文件" };
  const { copyOriginals } = await import("./raven-clipboard.mjs");
  return copyOriginals(event.sender.session, serviceConfig.localUrl, ids, image === true, asJpg === true);
});

ipcMain.handle("raven:open-original", async (event, id, deleted) => {
  if (!mainWindow || !serviceConfig || event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame ||
      new URL(event.senderFrame.url).origin !== new URL(serviceConfig.localUrl).origin) return { error: "请在画廊主窗口打开文件" };
  const { openOriginal } = await import("./raven-open-original.mjs");
  return openOriginal(event.sender.session, serviceConfig.localUrl, id, deleted === true);
});

ipcMain.handle("raven:choose-library", async (event) => {
  if (!mainWindow || !serviceConfig || event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame ||
      new URL(event.senderFrame.url).origin !== new URL(serviceConfig.localUrl).origin) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "选择已有素材库", properties: ["openDirectory", "treatPackageAsDirectory"],
  });
  return result.canceled ? null : result.filePaths[0] ?? null;
});
ipcMain.handle("raven:window-minimize", (event) => {
  BrowserWindow.fromWebContents(event.sender)?.minimize();
});
ipcMain.handle("raven:window-toggle-maximize", (event) => {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window) return false;
  if (window.isMaximized()) window.unmaximize();
  else window.maximize();
  return window.isMaximized();
});
ipcMain.handle("raven:window-is-maximized", (event) => {
  return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false;
});
ipcMain.handle("raven:window-close", (event) => {
  BrowserWindow.fromWebContents(event.sender)?.close();
});

app.on("before-quit", (event) => {
  if (shuttingDown) return;
  event.preventDefault();
  shuttingDown = true;
  tray?.destroy();
  tray = null;
  void (async () => {
    await startup;
    if (stopStartedService) {
      await stopOwnedService("desktop", serviceConfig ?? undefined);
    }
  })().catch((error) => {
    console.error("无法停止桌面应用启动的服务", error);
  }).finally(() => app.exit(0));
});
