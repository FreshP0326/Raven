// @ts-check
import { BrowserWindow, dialog } from "electron";
import { randomUUID } from "node:crypto";

/** @typedef {"pixiv" | "x" | "instagram" | "pinterest" | "behance"} Site */
/** @typedef {{saved: boolean, error?: string, unverified?: boolean}} LoginResult */
const sites = {
  behance: { name: "Behance", login: "https://www.behance.net/login", home: "https://www.behance.net" },
  instagram: { name: "Instagram", login: "https://www.instagram.com/accounts/login/", home: "https://www.instagram.com" },
  pinterest: { name: "Pinterest", login: "https://www.pinterest.com/login/", home: "https://www.pinterest.com" },
  pixiv: { name: "Pixiv", login: "https://accounts.pixiv.net/login", home: "https://www.pixiv.net" },
  x: { name: "X", login: "https://x.com/i/flow/login", home: "https://x.com" },
};
const transientLoadErrors = new Set([
  "ERR_CONNECTION_CLOSED", "ERR_CONNECTION_RESET", "ERR_CONNECTION_REFUSED",
  "ERR_CONNECTION_TIMED_OUT", "ERR_TIMED_OUT", "ERR_NETWORK_CHANGED",
  "ERR_NAME_NOT_RESOLVED", "ERR_INTERNET_DISCONNECTED", "ERR_EMPTY_RESPONSE",
  "ERR_PROXY_CONNECTION_FAILED", "ERR_TUNNEL_CONNECTION_FAILED",
]);

/** @type {Electron.BrowserWindow | undefined} */
let active;

/** @param {Site} site @param {string} url */
function atHome(site, url) {
  const page = URL.parse(url);
  if (site === "behance") return page?.origin === sites.behance.home && !/^\/(?:login|auth|signup)(?:\/|$)/.test(page.pathname);
  return page?.origin === sites[site].home &&
    (site === "x" ? /^\/home\/?$/.test(page.pathname) : /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/?)?$/i.test(page.pathname));
}

/** Only use this invocation's isolated site session, never Raven's own browser profile.
 * @param {Site} site @param {Electron.Session} session */
async function account(site, session) {
  const url = sites[site].home;
  /** @param {string} name */
  const value = async name => (await session.cookies.get({ url, name }))[0]?.value;
  if (site === "pixiv") {
    const phpsessid = await value("PHPSESSID");
    return phpsessid && /^\d+_/.test(phpsessid) ? { phpsessid } : null;
  }
  if (site === "behance") {
    // Keep only Behance's own site session. Never include Adobe identity or challenge cookies.
    const cookies = await session.cookies.get({ url });
    const records = cookies.flatMap(cookie => {
      if (!cookie.domain || !/^\.?(?:www\.)?behance\.net$/i.test(cookie.domain) ||
          !/^(?:behance(?:_session)?|be_session|bcp_session|session(?:id)?|PHPSESSID|ilo\d+)$/i.test(cookie.name) ||
          !cookie.value || /[\t\r\n]/.test(cookie.value)) return [];
      return [[cookie.domain, cookie.hostOnly ? "FALSE" : "TRUE", cookie.path || "/", "TRUE",
        Math.floor(cookie.expirationDate ?? 0), cookie.name, cookie.value].join("\t")];
    });
    return records.length ? { credential: records.sort().join("\n") } : null;
  }
  if (site === "instagram" || site === "pinterest") {
    const instagram = site === "instagram";
    const names = instagram ? ["sessionid", "csrftoken", "ds_user_id"] : ["_pinterest_sess", "_auth", "csrftoken"];
    const cookies = await session.cookies.get({ url });
    const selected = names.map(name => cookies.find(cookie => cookie.name === name));
    if (!selected[0]?.value || (!instagram && selected[1]?.value !== "1")) return null;
    const credential = selected.flatMap(cookie => {
      if (!cookie || /[\r\n\t]/.test(cookie.value)) return [];
      return [["." + site + ".com", "TRUE", "/", "TRUE", Math.floor(cookie.expirationDate ?? 0), cookie.name, cookie.value].join("\t")];
    }).join("\n");
    return credential ? { credential } : null;
  }
  const [authToken, ct0] = await Promise.all([value("auth_token"), value("ct0")]);
  return authToken && ct0 ? { authToken, ct0 } : null;
}

/** @param {Electron.BrowserWindow} parent @param {string} localUrl @param {Site} site
 * @returns {Promise<LoginResult>} */
export async function loginSite(parent, localUrl, site) {
  if (active) {
    active.focus();
    return { saved: false, error: "请先完成已打开的登录" };
  }
  const origin = new URL(localUrl);
  if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1") return { saved: false, error: "请使用本机服务" };
  const { name, login } = sites[site];
  const win = new BrowserWindow({
    parent, width: 880, height: 800, autoHideMenuBar: true, title: name + " 登录",
    webPreferences: { partition: "login-" + randomUUID(), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  active = win;
  const page = win.webContents;
  const session = page.session;
  const origins = new Set([sites[site].home, new URL(login).origin]);
  if (site === "behance") {
    for (const host of ["behance.net", "auth.services.adobe.com", "account.adobe.com", "adobeid-na1.services.adobe.com",
      "adobeid.services.adobe.com", "ims-na1.adobelogin.com", "ims-na1.adobe.com", "auth.adobe.com"]) {
      origins.add("https://" + host);
    }
  }
  page.setWindowOpenHandler(({ url }) => {
    const target = URL.parse(url);
    if (site === "behance" && target?.protocol === "https:" && origins.has(target.origin))
      void win.loadURL(target.href).catch(() => {});
    return { action: "deny" };
  });
  session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  session.on("will-download", event => event.preventDefault());
  // Pixiv sign-in uses email/password here, without Windows security-key prompts.
  if (site === "pixiv") {
    session.webRequest.onHeadersReceived({ urls: ["https://accounts.pixiv.net/*"] }, (details, done) => {
      const headers = details.responseHeaders ?? {};
      const key = Object.keys(headers).find(k => k.toLowerCase() === "permissions-policy") ?? "Permissions-Policy";
      done({ responseHeaders: { ...headers, [key]: [...(headers[key] ?? []), "publickey-credentials-get=()"] } });
    });
  }
  // Limit the sign-in window to the selected provider and its own account pages.
  /** @param {Electron.Event<{url: string; isMainFrame: boolean}>} event */
  function restrict(event) {
    if (!event.isMainFrame) return;
    const target = URL.parse(event.url);
    if (!target || target.protocol !== "https:" || !origins.has(target.origin))
      event.preventDefault();
  }
  page.on("will-navigate", restrict);
  page.on("will-redirect", restrict);
  win.on("page-title-updated", event => event.preventDefault());
  page.on("did-navigate", (_event, url) => win.setTitle(name + " 登录 · " + new URL(url).origin));

  return new Promise(resolve => {
    let pending = false;
    let changed = false;
    let saving = false;
    let loginWarning = "";
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let recheck;
    /** @param {LoginResult} result */
    function finish(result) {
      resolve(result);
      if (!win.isDestroyed()) win.destroy();
    }
    win.once("closed", () => {
      clearTimeout(recheck);
      if (active === win) active = undefined;
      session.cookies.off("changed", check);
      void session.clearStorageData().catch(() => {});
      if (!saving) resolve({ saved: false, error: loginWarning || undefined });
    });
    async function check() {
      if (win.isDestroyed() || !atHome(site, page.getURL())) return;
      if (pending) {
        changed = true;
        return;
      }
      pending = true;
      changed = false;
      try {
        if (site === "behance") {
          // A successful page load, or an Adobe redirect alone, is not proof of sign-in.
          const signedIn = await page.executeJavaScript(
            `Boolean(document.querySelector('a[href*="/logout"],a[href*="/signout"],a[href^="/settings"],a[href^="/portfolio/editor"],[data-testid="user-menu"]'))`
          ).catch(() => false);
          if (!signedIn || win.isDestroyed() || !atHome(site, page.getURL())) return;
          loginWarning = "未能确认 Behance 的同步授权，原账号未变更。";
        }
        const candidate = await account(site, session);
        if (!candidate || win.isDestroyed() || !atHome(site, page.getURL())) return;
        loginWarning = "";
        const { response } = await dialog.showMessageBox(win, {
          type: "question", message: "将此 " + name + " 账号关联到 Raven？",
          detail: "Raven 会在本机加密保存登录会话，供后台同步使用，并替换该站点原有的网页会话。",
          buttons: ["关联账号", "取消"], defaultId: 0, cancelId: 1,
        });
        if (win.isDestroyed()) return;
        if (response !== 0) return finish({ saved: false });
        let saveIfOffline = false;
        while (!win.isDestroyed()) {
          const body = await account(site, session);
          if (!body || candidate.phpsessid !== body.phpsessid || candidate.authToken !== body.authToken ||
              candidate.credential !== body.credential ||
              win.isDestroyed() || !atHome(site, page.getURL()) || parent.isDestroyed() ||
              URL.parse(parent.webContents.getURL())?.origin !== origin.origin)
            return finish({ saved: false, error: "登录状态已变化，请重试" });
          saving = true;
          const res = await parent.webContents.session.fetch(new URL("/api/admin/site-accounts/" + site, origin).href, {
            method: "PUT", credentials: "include", redirect: "error", cache: "no-store",
            headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
            body: JSON.stringify(saveIfOffline ? { ...body, saveIfOffline } : body), signal: AbortSignal.timeout(45000),
          });
          const payload = await res.json().catch(() => null);
          if (res.ok) {
            const unverified = site === "pixiv" && saveIfOffline &&
              !payload?.sites?.find(/** @param {{site: string}} item */ item => item.site === "pixiv")?.lastVerifiedAt;
            return finish({ saved: true, unverified });
          }
          const message = res.status === 403 || res.status === 401 ? "请重新登录 Raven 管理员账号"
            : typeof payload?.error === "string" ? payload.error : name + " 会话保存失败（HTTP " + res.status + "）";
          if (win.isDestroyed() || res.status === 403 || res.status === 401)
            return finish({ saved: false, error: message });
          if (site === "pixiv" && payload?.code === "pixiv-access-denied") {
            saving = false;
            // Leave the official site usable without re-triggering account association.
            page.off("did-finish-load", check);
            page.off("did-navigate-in-page", check);
            session.cookies.off("changed", check);
            changed = false;
            const choice = await dialog.showMessageBox(win, {
              type: "warning", message: "Pixiv 拒绝了 Raven 的后台请求（HTTP 403）",
              detail: "本次未关联账号。你可以继续浏览 Pixiv 官网，关闭窗口后本次网页登录会失效。",
              buttons: ["继续浏览官网", "关闭窗口"], defaultId: 0, cancelId: 1,
            });
            if (win.isDestroyed() || choice.response !== 0) return finish({ saved: false, error: message });
            active = undefined;
            resolve({ saved: false, error: "Pixiv 官网已打开，Raven 后台未获授权（HTTP 403）" });
            return;
          }
          const offline = site === "pixiv" && payload?.code === "pixiv-unreachable";
          const buttons = offline ? ["重试验证", "先保存，稍后验证", "取消"] : ["重试", "取消"];
          saving = false;
          const choice = await dialog.showMessageBox(win, {
            type: "warning", message, buttons, cancelId: buttons.length - 1, defaultId: 0,
            detail: offline ? "先保存会替换原有网页会话。网络恢复后，请在「站点与账号」中验证。" : "重试会使用当前登录窗口，无需重新输入密码。",
          });
          if (choice.response === buttons.length - 1) return finish({ saved: false });
          saveIfOffline = offline && choice.response === 1;
        }
      } catch {
        finish({ saved: false, error: "关联失败，请检查本机服务和网络后重试" });
      } finally {
        pending = false;
        if (changed && !win.isDestroyed()) void check();
      }
    }
    if (site === "behance") {
      page.on("did-finish-load", () => {
        clearTimeout(recheck);
        const url = URL.parse(page.getURL());
        loginWarning = "";
        if (url?.origin !== sites.behance.home) return;
        recheck = setTimeout(() => {
          if (win.isDestroyed() || saving || pending || URL.parse(page.getURL())?.origin !== sites.behance.home) return;
          if (/client challenge|access denied/i.test(page.getTitle())) {
            loginWarning = "Behance 尚未通过访问检查，请稍后重试或检查网络设置。";
            win.setTitle("Behance 登录 · 等待站点访问检查");
          } else void check();
        }, 3500);
      });
    }
    page.on("did-finish-load", check);
    page.on("did-navigate-in-page", check);
    session.cookies.on("changed", check);
    let retries = 0;
    let loaded = false;
    let recovering = false;
    function openLogin() {
      if (win.isDestroyed()) return;
      win.setTitle(name + (retries ? " 登录 · 正在重试 " + retries + "/2" : " 登录 · 正在连接"));
      // Only open the fixed GET entry point. Never replay a form submission.
      void win.loadURL(login).catch(() => {});
    }
    page.on("did-navigate", (_event, url, status) => {
      if (URL.parse(url)?.protocol === "https:" && status >= 200 && status < 400) loaded = true;
    });
    page.on("did-fail-load", async (_event, code, description, url, main) => {
      if (!main || code === -3 || saving || recovering || win.isDestroyed()) return;
      recovering = true;
      const reason = description.replace(/^net::/, "");
      if (!loaded && url === login && transientLoadErrors.has(reason) && retries < 2) {
        retries++;
        win.setTitle(name + " 登录 · 连接中断，正在重试 " + retries + "/2");
        await new Promise(done => setTimeout(done, 1000 * retries));
        recovering = false;
        if (!loaded) openLogin();
        return;
      }
      const host = URL.parse(url)?.hostname || new URL(login).hostname;
      const message = name + " 无法加载 " + host + "（" + (reason || code) + "）";
      try {
        const { response } = await dialog.showMessageBox(win, {
          type: "warning", message, buttons: ["重新打开登录页", "取消"], cancelId: 1,
          detail: "请检查系统网络和代理。重新打开会保留本窗口的会话，不会自动提交登录信息。",
        });
        if (win.isDestroyed()) return;
        if (response !== 0) return finish({ saved: false, error: message });
        retries = 0;
        recovering = false;
        openLogin();
      } catch {
        finish({ saved: false, error: message });
      }
    });
    openLogin();
  });
}
