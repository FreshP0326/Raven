// @ts-check
// Electron loads sandboxed preloads as CommonJS.
// eslint-disable-next-line @typescript-eslint/no-require-imports, no-undef
const { contextBridge, ipcRenderer } = require("electron");

/** @param {(maximized: boolean) => void} listener */
function onMaximizedChange(listener) {
  /** @param {import("electron").IpcRendererEvent} _event @param {boolean} maximized */
  const handler = (_event, maximized) => listener(maximized);
  ipcRenderer.on("raven:window-maximized-change", handler);
  return () => ipcRenderer.removeListener("raven:window-maximized-change", handler);
}

contextBridge.exposeInMainWorld("ravenDesktop", Object.freeze({
  platform: process.platform,
  arch: process.arch,
  /** @param {"pixiv" | "x"} site */
  loginSite: site => ipcRenderer.invoke("raven:login-site", site),
  /** @param {string[]} ids @param {boolean} image @param {boolean} [asJpg] */
  copyOriginals: (ids, image, asJpg) => ipcRenderer.invoke("raven:copy-originals", ids, image, asJpg),
  /** @param {string} id @param {boolean} [deleted] */
  openOriginal: (id, deleted) => ipcRenderer.invoke("raven:open-original", id, Boolean(deleted)),
  /** @param {string} action @param {string} [value] @param {string} [token] */
  maintenance: (action, value, token) => ipcRenderer.invoke("raven:maintenance", action, value, token),
  chooseLibrary: () => ipcRenderer.invoke("raven:choose-library"),
  minimize: () => ipcRenderer.invoke("raven:window-minimize"),
  toggleMaximize: () => ipcRenderer.invoke("raven:window-toggle-maximize"),
  close: () => ipcRenderer.invoke("raven:window-close"),
  isMaximized: () => ipcRenderer.invoke("raven:window-is-maximized"),
  onMaximizedChange,
}));
