// @ts-check
import { dialog, ipcMain, systemPreferences } from "electron";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

/** @param {import('node:child_process').ChildProcess} child @param {object} payload */
function request(child, payload) {
  const id = randomUUID();
  return new Promise(resolve => {
    /** @param {object} result */
    function finish(result) {
      clearTimeout(timer);
      child.off("message", receive);
      child.off("exit", disconnected);
      resolve(result);
    }
    function disconnected() { finish({ error: "服务已断开，请重新登录确认状态" }); }
    /** @param {unknown} message */
    function receive(message) {
      if (message && typeof message === "object" && "type" in message && message.type === "maintenance-result" &&
          "id" in message && message.id === id && "result" in message && message.result && typeof message.result === "object") finish(message.result);
    }
    const timer = setTimeout(() => finish({ error: "操作超时，请重新检查状态" }), 20000);
    child.on("message", receive);
    child.once("exit", disconnected);
    child.send({ ...payload, type: "maintenance", id }, err => { if (err) disconnected(); });
  });
}

/** @param {()=>{window: Electron.BrowserWindow|null, url?: string, child: import("node:child_process").ChildProcess|null}} context */
export function registerMaintenance(context) {
  let busy = false;
  /** @type {{token:string, until:number, child:import("node:child_process").ChildProcess}|undefined} */
  let consent;
  ipcMain.handle("raven:maintenance", async (event, action, value, token) => {
    const { window, url, child } = context();
    const trusted = () => window && !window.isDestroyed() && url && child === context().child &&
      event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame &&
      new URL(event.senderFrame.url).origin === new URL(url).origin;
    if (!window || !url || !trusted() || !child?.connected) return { error: "请退出独立运行的服务，再由 Raven 桌面端启动" };
    if (busy) return { error: "请等待当前操作完成" };
    busy = true;
    try {
      if (action === "verify") {
        consent = undefined;
        if (process.platform === "win32") {
          const hwnd = window.getNativeWindowHandle().readBigUInt64LE().toString();
          const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
          const { stdout } = await promisify(execFile)(powershell, ["-NoProfile", "-NonInteractive", "-Mta", "-File",
            join(import.meta.dirname, "windows", "verify-user.ps1"), hwnd], { windowsHide: true, timeout: 150000 });
          if (!trusted() || stdout.trim() !== "0") return { error: "Windows 未确认身份，请检查 Windows Hello 设置后重试" };
        } else if (process.platform === "darwin") {
          if (systemPreferences.canPromptTouchID()) {
            try {
              await systemPreferences.promptTouchID("重设 Raven 管理员口令");
            } catch {
              return { error: "macOS 未确认身份，已取消重设" };
            }
          } else {
            try {
              await promisify(execFile)("/usr/bin/osascript", [
                "-e",
                'do shell script "/usr/bin/true" with administrator privileges with prompt "Raven 需要验证您的 macOS 账户身份以重设管理员口令"',
              ], { timeout: 150000 });
            } catch {
              return { error: "macOS 未确认身份，请确认账户权限后重试" };
            }
          }
          if (!trusted()) return { error: "窗口状态已变化，请重新验证" };
        } else if (process.platform === "linux") {
          const trueBin = existsSync("/usr/bin/true") ? "/usr/bin/true" : "/bin/true";
          try {
            await promisify(execFile)("pkexec", [trueBin], { timeout: 150000 });
          } catch (error) {
            if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
              return { error: "未检测到 pkexec（Polkit），无法弹出本机身份验证窗口。请安装 Polkit 或通过修改配置重设口令" };
            }
            return { error: "系统未确认身份，请检查桌面身份验证代理后重试" };
          }
          if (!trusted()) return { error: "窗口状态已变化，请重新验证" };
        } else {
          return { error: "当前系统不支持本机桌面身份验证" };
        }
        consent = { token: randomUUID(), until: Date.now() + 120000, child };
        return { token: consent.token };
      }
      if (action === "reset") {
        if (!consent || token !== consent.token || child !== consent.child || Date.now() >= consent.until || typeof value !== "string")
          return { error: "验证已失效，请重新验证" };
        consent = undefined;
        return await request(child, { action, password: value });
      }
      if (action !== "inspect" && action !== "choose") return { error: "无效操作" };
      const admin = async () => {
        const res = await event.sender.session.fetch(new URL("/api/admin/access", url).href,
          { credentials: "include", redirect: "error", cache: "no-store" });
        await res.body?.cancel();
        return res.ok && trusted();
      };
      if (!await admin()) return { error: "请使用管理员身份登录" };
      if (action === "inspect") return await request(child, { action });
      if (value !== "gallery" && value !== "ffmpeg" && value !== "7zip") return { error: "未知工具" };
      const windows = process.platform === "win32";
      const commands = value === "gallery" ? ["gallery-dl"] : value === "ffmpeg" ? ["ffmpeg"] : ["7z", "7zz"];
      const name = commands.map(command => windows ? command + ".exe" : command).join(" 或 ");
      const selected = await dialog.showOpenDialog(window, { title: "选择可信来源的 " + name, buttonLabel: "选择并运行版本检测",
        properties: ["openFile"], filters: windows ? [{ name, extensions: ["exe"] }] : [] });
      if (selected.canceled || !selected.filePaths[0]) return { cancelled: true };
      if (!await admin()) return { error: "登录已过期，请重新登录" };
      return await request(child, { action, tool: value, path: selected.filePaths[0] });
    } catch {
      return {
        error: action === "verify"
          ? process.platform === "win32"
            ? "无法启动身份验证，请确认 Windows Hello 已启用"
            : "无法启动本机身份验证，请重试或通过修改配置重设口令"
          : "操作未完成，请检查本机服务",
      };
    } finally { busy = false; }
  });
}
