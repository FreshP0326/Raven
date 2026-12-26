#!/usr/bin/env node
// @ts-check
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { consumeStopRequest, getAccessUrls, getServiceStatus, startService, stopOwnedService, waitForServiceProcess } from "./raven-service.mjs";

const help = `Raven 命令行

用法：
  raven                 前台启动服务
  raven open            启动或复用服务，并打开浏览器
  raven status          查看服务状态
  raven stop            停止由 CLI 启动的服务
  raven --help          显示帮助`;

/** @param {string[]} urls */
function printUrls(urls) {
  console.log(`本机地址  ${urls[0]}`);
  for (const url of urls.slice(1)) console.log(`访问地址  ${url}`);
}

/** @param {string} url */
async function openBrowser(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("只支持 HTTP 或 HTTPS 地址");
  const command = process.platform === "win32" ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", parsed.href] : [parsed.href];
  const browser = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  await new Promise((resolve, reject) => {
    browser.once("spawn", resolve);
    browser.once("error", reject);
  });
  browser.unref();
}

async function runForeground() {
  const service = await startService({ owner: "cli", detached: false, nodePath: process.execPath });
  printUrls(getAccessUrls(service.config));
  if (!service.startedByUs) {
    const owner = service.owner?.owner === "desktop" ? "桌面应用" : service.owner?.owner === "cli" ? "其他 CLI 会话" : "其他入口";
    console.log(`服务已由${owner}启动。此命令不会停止它。`);
    return;
  }
  if (!service.child || !service.owner) throw new Error("服务已启动，但无法取得服务进程信息");
  console.log("CLI 正在前台运行。按 Ctrl+C 停止此服务。");

  let forcedStopTimer;
  let stopping = false;
  /** @param {"SIGINT" | "SIGTERM"} signal */
  const handleSignal = (signal) => {
    if (stopping) return;
    stopping = true;
    process.exitCode = signal === "SIGINT" ? 130 : 143;
    service.child?.kill(signal);
    forcedStopTimer = setTimeout(() => void stopOwnedService("cli"), 5_000);
    forcedStopTimer.unref();
  };
  const onInterrupt = () => handleSignal("SIGINT");
  const onTermination = () => handleSignal("SIGTERM");
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTermination);
  try {
    const result = await waitForServiceProcess(service.child);
    if (!process.exitCode) {
      const stoppedByCommand = await consumeStopRequest(service.config, service.owner.pid);
      process.exitCode = stoppedByCommand ? 0 : result.code ?? 1;
    }
  } finally {
    clearTimeout(forcedStopTimer);
    process.removeListener("SIGINT", onInterrupt);
    process.removeListener("SIGTERM", onTermination);
  }
}

/** @param {string[]} args */
export async function runCli(args) {
  const [command, extra] = args;
  if (!command) {
    await runForeground();
    return;
  }
  if (command === "--help" || command === "-h") {
    console.log(help);
    return;
  }
  if (extra) throw new Error(`未知参数：${extra}\n\n${help}`);

  if (command === "status") {
    const status = await getServiceStatus();
    if (!status.running) {
      console.log("服务已停止");
      return;
    }
    console.log(`服务正在运行${status.owner ? `，由 ${status.owner.owner} 启动` : ""}`);
    printUrls(getAccessUrls(status.config));
    return;
  }

  if (command === "stop") {
    if (await stopOwnedService("cli")) {
      console.log("CLI 启动的服务已停止");
      return;
    }
    const status = await getServiceStatus();
    if (status.running) {
      const owner = status.owner?.owner === "desktop" ? "桌面应用" : status.owner?.owner === "cli" ? "另一个 CLI 会话" : "其他入口";
      console.log(`服务由${owner}启动，未停止`);
    } else {
      console.log("没有运行中的 CLI 服务");
    }
    return;
  }

  if (command === "open") {
    const service = await startService({ owner: "cli", detached: true, nodePath: process.execPath });
    const urls = getAccessUrls(service.config);
    printUrls(urls);
    await openBrowser(urls[0]);
    return;
  }

  throw new Error(`未知命令：${command}\n\n${help}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
