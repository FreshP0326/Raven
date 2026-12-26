import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, stat, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type SiteAccountKey = "pixiv" | "danbooru" | "gelbooru" | "x" | "misskey" | "mastodon" | "bluesky" | "bilibili" | "behance" | "artstation" | "instagram" | "pinterest" | "tumblr";
export type StorageProtection = "windows-dpapi" | "local-keyfile";
export type CapabilityState = "ready" | "needs-account" | "needs-tool" | "limited";

export interface PixivAccountRecord {
  phpsessid?: string;
  refreshToken?: string;
  updatedAt: number;
  lastVerifiedAt?: string | null;
  lastError?: string | null;
}

export interface BooruAccountRecord {
  login: string;
  apiKey: string;
  updatedAt: number;
  lastVerifiedAt?: string | null;
  lastError?: string | null;
}

export interface XAccountRecord {
  authToken: string;
  ct0: string;
  updatedAt: number;
  lastVerifiedAt?: string | null;
  lastError?: string | null;
}
export interface GenericSiteAccountRecord {
  credential: string;
  updatedAt: number;
  lastVerifiedAt?: string | null;
  lastError?: string | null;
}

export interface StoredSiteAccounts {
  version: 1;
  pixiv?: PixivAccountRecord;
  danbooru?: BooruAccountRecord;
  gelbooru?: BooruAccountRecord;
  x?: XAccountRecord;
  generic?: Partial<Record<Exclude<SiteAccountKey, "pixiv" | "danbooru" | "gelbooru" | "x">, GenericSiteAccountRecord>>;
}

export interface SiteAccountSummary {
  site: SiteAccountKey;
  label: string;
  configured: boolean;
  maskedIdentity: string | null;
  hasWebSession?: boolean;
  hasSyncCredential?: boolean;
  capabilities: {
    browse: CapabilityState;
    favorites: CapabilityState;
    original: CapabilityState;
    sync: CapabilityState;
  };
  lastVerifiedAt: string | null;
  lastError: string | null;
  syncNote: string;
}

export interface GalleryDlCredentials {
  danbooru?: { username: string; apiKey: string };
  gelbooru?: { userId: string; apiKey: string };
  pixiv?: { refreshToken: string };
  x?: { authToken: string; ct0: string };
  generic?: Partial<Record<Exclude<SiteAccountKey, "pixiv" | "danbooru" | "gelbooru" | "x">, { credential: string }>>;
}

interface EncryptedEnvelope {
  version: 1;
  iv: string;
  tag: string;
  ciphertext: string;
}

const encPath = (dataDir: string) => join(dataDir, "site-accounts.enc.json");
const dpapiKeyPath = (dataDir: string) => join(dataDir, "site-accounts.key.dpapi");
const localKeyPath = (dataDir: string) => join(dataDir, "site-accounts.key");

const keyCache = new Map<string, { key: Buffer; protection: StorageProtection }>();

export const SITE_ACCOUNT_LABELS: Record<SiteAccountKey, string> = {
  pixiv: "Pixiv",
  danbooru: "Danbooru",
  gelbooru: "Gelbooru",
  x: "X / Twitter",
  misskey: "Misskey", mastodon: "Mastodon", bluesky: "Bluesky", bilibili: "Bilibili", behance: "Behance", artstation: "ArtStation", instagram: "Instagram", pinterest: "Pinterest", tumblr: "Tumblr",
};

export function isSiteAccountKey(value: unknown): value is SiteAccountKey {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(SITE_ACCOUNT_LABELS, value);
}

function runPowerShellStdin(script: string, stdinData: string, timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("DPAPI timeout"));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && stdout.trim()) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || `DPAPI exited ${code ?? "null"}`));
    });
    child.stdin.end(stdinData, "utf8");
  });
}

async function protectWithDpapi(rawKey: Buffer): Promise<string> {
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$b64=[Console]::In.ReadToEnd().Trim()",
    "$bytes=[Convert]::FromBase64String($b64)",
    "$enc=[Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Convert]::ToBase64String($enc))",
  ].join("; ");
  return runPowerShellStdin(script, rawKey.toString("base64"));
}

async function unprotectWithDpapi(protectedB64: string): Promise<Buffer> {
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$b64=[Console]::In.ReadToEnd().Trim()",
    "$bytes=[Convert]::FromBase64String($b64)",
    "$dec=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Convert]::ToBase64String($dec))",
  ].join("; ");
  const out = await runPowerShellStdin(script, protectedB64.trim());
  const buf = Buffer.from(out, "base64");
  if (buf.length !== 32) throw new Error("Invalid DPAPI key length");
  return buf;
}

async function atomicWrite(path: string, content: string): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
  await rename(tmp, path);
}

async function getMasterKey(dataDir: string): Promise<{ key: Buffer; protection: StorageProtection }> {
  const cached = keyCache.get(dataDir);
  if (cached) return cached;

  await mkdir(dataDir, { recursive: true });
  const useDpapi = process.platform === "win32" && process.env.RAVEN_DISABLE_DPAPI !== "1";

  // 1. Check existing DPAPI key first (even if env toggles later, try if allowed)
  if (useDpapi) {
    try {
      const existing = await readFile(dpapiKeyPath(dataDir), "utf8");
      const key = await unprotectWithDpapi(existing);
      const entry = { key, protection: "windows-dpapi" as const };
      keyCache.set(dataDir, entry);
      return entry;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // Fall through to check local keyfile if present, else re-throw to avoid losing encrypted accounts.
        const fallback = await readFile(localKeyPath(dataDir), "utf8").catch(() => null);
        if (fallback) {
          const key = Buffer.from(fallback.trim(), "base64");
          if (key.length === 32) {
            const entry = { key, protection: "local-keyfile" as const };
            keyCache.set(dataDir, entry);
            return entry;
          }
        }
        throw error;
      }
    }
  }

  // 2. Check existing local keyfile
  try {
    const existing = await readFile(localKeyPath(dataDir), "utf8");
    const key = Buffer.from(existing.trim(), "base64");
    if (key.length === 32) {
      const entry = { key, protection: "local-keyfile" as const };
      keyCache.set(dataDir, entry);
      return entry;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  // 3. Create new key
  const key = randomBytes(32);
  if (useDpapi) {
    try {
      const protectedB64 = await protectWithDpapi(key);
      await atomicWrite(dpapiKeyPath(dataDir), protectedB64);
      const entry = { key, protection: "windows-dpapi" as const };
      keyCache.set(dataDir, entry);
      return entry;
    } catch {
      // Headless or sandboxed session without DPAPI access: fall back cleanly to 0o600 local keyfile.
    }
  }
  await atomicWrite(localKeyPath(dataDir), key.toString("base64"));
  const entry = { key, protection: "local-keyfile" as const };
  keyCache.set(dataDir, entry);
  return entry;
}

const decrypted = new Map<string, { signature: string; store: StoredSiteAccounts }>();

export function clearSiteAccountsKeyCache(dataDir?: string): void {
  if (dataDir) decrypted.delete(dataDir);
  else decrypted.clear();
  if (dataDir) keyCache.delete(dataDir);
  else keyCache.clear();
}

export async function getSiteAccountStorageProtection(dataDir: string): Promise<StorageProtection> {
  try {
    const raw = await readFile(dpapiKeyPath(dataDir), "utf8");
    if (raw.trim()) return "windows-dpapi";
  } catch { /* check local key */ }
  try {
    const raw = await readFile(localKeyPath(dataDir), "utf8");
    if (raw.trim()) return "local-keyfile";
  } catch { /* not initialized yet */ }
  return process.platform === "win32" && process.env.RAVEN_DISABLE_DPAPI !== "1"
    ? "windows-dpapi"
    : "local-keyfile";
}

function emptyStore(): StoredSiteAccounts {
  return { version: 1 };
}

function encryptStore(key: Buffer, store: StoredSiteAccounts): EncryptedEnvelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(store), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

function decryptStore(key: Buffer, envelope: EncryptedEnvelope): StoredSiteAccounts {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8");
  const parsed: unknown = JSON.parse(plain);
  if (!parsed || typeof parsed !== "object" || (parsed as { version?: unknown }).version !== 1) {
    throw new Error("站点账号存储格式无效");
  }
  return parsed as StoredSiteAccounts;
}

export function validatePixivSession(value: unknown): string {
  if (typeof value !== "string" || !/^\d{1,20}_[A-Za-z0-9_.-]{1,4000}$/.test(value.trim())) {
    throw new Error("Pixiv PHPSESSID 格式无效，应形如 123456_abcdef");
  }
  return value.trim();
}

export function validatePixivRefreshToken(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.-]{20,512}$/.test(value.trim())) {
    throw new Error("Pixiv refresh-token 格式无效");
  }
  return value.trim();
}

export function validateDanbooruAccount(login: unknown, apiKey: unknown): { login: string; apiKey: string } {
  const cleanLogin = typeof login === "string" ? login.trim() : "";
  const cleanKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!/^[^\s:]{1,100}$/u.test(cleanLogin) || !/^[\x21-\x7e]{1,512}$/.test(cleanKey)) {
    throw new Error("请检查 Danbooru 用户名和 API Key 格式");
  }
  return { login: cleanLogin, apiKey: cleanKey };
}

export function validateGelbooruAccount(login: unknown, apiKey: unknown): { login: string; apiKey: string } {
  const cleanLogin = typeof login === "string" ? login.trim() : "";
  const cleanKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!/^\d{1,20}$/.test(cleanLogin) || !/^[\x21-\x7e]{1,512}$/.test(cleanKey)) {
    throw new Error("Gelbooru 用户 ID 必须为数字，并请检查 API Key 格式");
  }
  return { login: cleanLogin, apiKey: cleanKey };
}

export function validateXAccount(authToken: unknown, ct0: unknown): { authToken: string; ct0: string } {
  const cleanAuth = typeof authToken === "string" ? authToken.trim() : "";
  const cleanCt0 = typeof ct0 === "string" ? ct0.trim() : "";
  if (!/^[A-Za-z0-9_-]{20,256}$/.test(cleanAuth) || !/^[A-Za-z0-9_-]{20,256}$/.test(cleanCt0)) {
    throw new Error("请检查 X 的 auth_token 和 ct0 格式");
  }
  return { authToken: cleanAuth, ct0: cleanCt0 };
}

function maskToken(value: string): string {
  if (value.length <= 6) return "***";
  return `${value.slice(0, 3)}***${value.slice(-3)}`;
}

function maskLogin(login: string): string {
  if (login.length <= 2) return `${login[0] ?? "*"}***`;
  if (login.length <= 5) return `${login.slice(0, 2)}***`;
  return `${login.slice(0, 2)}***${login.slice(-2)}`;
}

export async function readSiteAccounts(dataDir: string): Promise<StoredSiteAccounts> {
  let raw: string;
  let signature: string;
  try {
    const info = await stat(encPath(dataDir));
    signature = `${info.mtimeMs}:${info.size}:${info.ino}`;
    const cached = decrypted.get(dataDir);
    if (cached?.signature === signature) return structuredClone(cached.store);
    raw = await readFile(encPath(dataDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyStore();
    throw error;
  }
  const envelope = JSON.parse(raw) as EncryptedEnvelope;
  if (!envelope || envelope.version !== 1 || !envelope.iv || !envelope.tag || !envelope.ciphertext) {
    throw new Error("站点账号加密文件已损坏");
  }
  const { key } = await getMasterKey(dataDir);
  const store = decryptStore(key, envelope);
  decrypted.set(dataDir, { signature, store });
  return structuredClone(store);
}

async function writeSiteAccounts(dataDir: string, store: StoredSiteAccounts): Promise<StorageProtection> {
  const { key, protection } = await getMasterKey(dataDir);
  const envelope = encryptStore(key, store);
  await atomicWrite(encPath(dataDir), JSON.stringify(envelope, null, 2));
  decrypted.delete(dataDir);
  return protection;
}

export async function saveSiteAccount(
  dataDir: string,
  site: SiteAccountKey,
  patch:
    | { phpsessid?: string; refreshToken?: string; lastVerifiedAt?: string | null; lastError?: string | null }
    | { login: string; apiKey: string; lastVerifiedAt?: string | null; lastError?: string | null }
    | { authToken: string; ct0: string; lastVerifiedAt?: string | null; lastError?: string | null }
    | { credential: string; lastVerifiedAt?: string | null; lastError?: string | null },
): Promise<{ store: StoredSiteAccounts; protection: StorageProtection }> {
  const store = await readSiteAccounts(dataDir);
  const now = Date.now();
  if (site === "pixiv") {
    const p = patch as { phpsessid?: string; refreshToken?: string; lastVerifiedAt?: string | null; lastError?: string | null };
    const existing = store.pixiv;
    store.pixiv = {
      phpsessid: p.phpsessid !== undefined ? validatePixivSession(p.phpsessid) : existing?.phpsessid,
      refreshToken: p.refreshToken !== undefined ? validatePixivRefreshToken(p.refreshToken) : existing?.refreshToken,
      updatedAt: now,
      lastVerifiedAt: p.lastVerifiedAt !== undefined ? p.lastVerifiedAt : existing?.lastVerifiedAt ?? null,
      lastError: p.lastError !== undefined ? p.lastError : null,
    };
  } else if (site === "danbooru") {
    const p = patch as { login: string; apiKey: string; lastVerifiedAt?: string | null; lastError?: string | null };
    const valid = validateDanbooruAccount(p.login, p.apiKey);
    store.danbooru = {
      ...valid,
      updatedAt: now,
      lastVerifiedAt: p.lastVerifiedAt ?? null,
      lastError: p.lastError ?? null,
    };
  } else if (site === "gelbooru") {
    const p = patch as { login: string; apiKey: string; lastVerifiedAt?: string | null; lastError?: string | null };
    const valid = validateGelbooruAccount(p.login, p.apiKey);
    store.gelbooru = {
      ...valid,
      updatedAt: now,
      lastVerifiedAt: p.lastVerifiedAt ?? null,
      lastError: p.lastError ?? null,
    };
  } else {
    if (site !== "x") {
      const credential = typeof (patch as { credential?: unknown }).credential === "string" ? (patch as { credential: string }).credential.trim() : "";
      if (!credential || credential.length > 4000) throw new Error("请填写有效的站点凭据");
      store.generic ??= {};
      store.generic[site] = { credential, updatedAt: now, lastVerifiedAt: (patch as { lastVerifiedAt?: string | null }).lastVerifiedAt ?? null, lastError: null };
      const protection = await writeSiteAccounts(dataDir, store);
      return { store, protection };
    }
    const p = patch as { authToken: string; ct0: string; lastVerifiedAt?: string | null; lastError?: string | null };
    const valid = validateXAccount(p.authToken, p.ct0);
    store.x = {
      ...valid,
      updatedAt: now,
      lastVerifiedAt: p.lastVerifiedAt ?? null,
      lastError: p.lastError ?? null,
    };
  }
  const protection = await writeSiteAccounts(dataDir, store);
  return { store, protection };
}

export async function clearSiteAccount(
  dataDir: string,
  site: SiteAccountKey,
  field?: "phpsessid" | "refreshToken",
): Promise<StoredSiteAccounts> {
  const store = await readSiteAccounts(dataDir);
  if (site === "pixiv" && field && store.pixiv) {
    if (field === "phpsessid") delete store.pixiv.phpsessid;
    if (field === "refreshToken") delete store.pixiv.refreshToken;
    if (!store.pixiv.phpsessid && !store.pixiv.refreshToken) delete store.pixiv;
    else store.pixiv.updatedAt = Date.now();
  } else {
    if (site === "x") delete store.x;
    else if (site === "danbooru") delete store.danbooru;
    else if (site === "gelbooru") delete store.gelbooru;
    else if (store.generic) delete store.generic[site as Exclude<SiteAccountKey, "pixiv" | "danbooru" | "gelbooru" | "x">];
  }
  await writeSiteAccounts(dataDir, store);
  return store;
}

export async function recordSiteVerification(
  dataDir: string,
  site: SiteAccountKey,
  ok: boolean,
  errorMessage: string | null = null,
): Promise<void> {
  const store = await readSiteAccounts(dataDir);
  const record = site === "x" ? store.x : site === "pixiv" ? store.pixiv : site === "danbooru" ? store.danbooru : site === "gelbooru" ? store.gelbooru : store.generic?.[site];
  if (!record) return;
  record.lastVerifiedAt = new Date().toISOString();
  record.lastError = ok ? null : (errorMessage ?? "验证失败");
  await writeSiteAccounts(dataDir, store);
}

export function getGalleryDlCredentialsFromStore(store: StoredSiteAccounts): GalleryDlCredentials {
  const creds: GalleryDlCredentials = {};
  if (store.danbooru?.login && store.danbooru?.apiKey) {
    creds.danbooru = { username: store.danbooru.login, apiKey: store.danbooru.apiKey };
  }
  if (store.gelbooru?.login && store.gelbooru?.apiKey) {
    creds.gelbooru = { userId: store.gelbooru.login, apiKey: store.gelbooru.apiKey };
  } else if (process.env.GELBOORU_USER_ID && process.env.GELBOORU_API_KEY) {
    creds.gelbooru = { userId: process.env.GELBOORU_USER_ID, apiKey: process.env.GELBOORU_API_KEY };
  }
  if (store.pixiv?.refreshToken) {
    creds.pixiv = { refreshToken: store.pixiv.refreshToken };
  }
  if (store.x?.authToken && store.x?.ct0) {
    creds.x = { authToken: store.x.authToken, ct0: store.x.ct0 };
  }
  if (store.generic) {
    creds.generic = Object.fromEntries(Object.entries(store.generic).flatMap(([site, record]) => record?.credential ? [[site, { credential: record.credential }]] : [])) as GalleryDlCredentials["generic"];
  }
  return creds;
}

export async function getGalleryDlCredentials(dataDir: string): Promise<GalleryDlCredentials> {
  const store = await readSiteAccounts(dataDir).catch(() => emptyStore());
  return getGalleryDlCredentialsFromStore(store);
}

export function summarizeSiteAccounts(
  store: StoredSiteAccounts,
  galleryDlAvailable: boolean,
): SiteAccountSummary[] {
  const envGelbooru = Boolean(process.env.GELBOORU_USER_ID && process.env.GELBOORU_API_KEY);
  const pixivWeb = Boolean(store.pixiv?.phpsessid);
  const pixivSync = Boolean(store.pixiv?.refreshToken);
  const danbooruOk = Boolean(store.danbooru?.login && store.danbooru?.apiKey);
  const gelbooruOk = Boolean((store.gelbooru?.login && store.gelbooru?.apiKey) || envGelbooru);
  const xOk = Boolean(store.x?.authToken && store.x?.ct0);

  const pixivId = store.pixiv?.phpsessid ? `${store.pixiv.phpsessid.split("_")[0]}***` : null;
  const pixivIdentity = pixivId
    ? (pixivSync ? `${pixivId} · 同步令牌已配置` : pixivId)
    : pixivSync
      ? `令牌 ${maskToken(store.pixiv!.refreshToken!)}`
      : null;

  const summaries: SiteAccountSummary[] = [
    {
      site: "pixiv",
      label: SITE_ACCOUNT_LABELS.pixiv,
      configured: pixivWeb || pixivSync,
      maskedIdentity: pixivIdentity,
      hasWebSession: pixivWeb,
      hasSyncCredential: pixivSync,
      capabilities: {
        browse: "ready",
        favorites: pixivWeb ? "ready" : "needs-account",
        original: pixivWeb ? "ready" : "limited",
        sync: !galleryDlAvailable ? "needs-tool" : pixivSync ? "ready" : "needs-account",
      },
      lastVerifiedAt: store.pixiv?.lastVerifiedAt ?? null,
      lastError: store.pixiv?.lastError ?? null,
      syncNote: "在线浏览和收藏使用 PHPSESSID；后台画师同步需要 gallery-dl 的 refresh-token。",
    },
    {
      site: "danbooru",
      label: SITE_ACCOUNT_LABELS.danbooru,
      configured: danbooruOk,
      maskedIdentity: danbooruOk ? maskLogin(store.danbooru!.login) : null,
      hasWebSession: danbooruOk,
      hasSyncCredential: danbooruOk,
      capabilities: {
        browse: "ready",
        favorites: danbooruOk ? "ready" : "needs-account",
        original: danbooruOk ? "ready" : "limited",
        sync: !galleryDlAvailable ? "needs-tool" : danbooruOk ? "ready" : "limited",
      },
      lastVerifiedAt: store.danbooru?.lastVerifiedAt ?? null,
      lastError: store.danbooru?.lastError ?? null,
      syncNote: "在线图库与画师同步共用同一组用户名和 API Key。",
    },
    {
      site: "gelbooru",
      label: SITE_ACCOUNT_LABELS.gelbooru,
      configured: gelbooruOk,
      maskedIdentity: store.gelbooru?.login
        ? maskLogin(store.gelbooru.login)
        : envGelbooru
          ? "环境变量已配置"
          : null,
      hasWebSession: gelbooruOk,
      hasSyncCredential: gelbooruOk,
      capabilities: {
        browse: gelbooruOk ? "ready" : "needs-account",
        favorites: gelbooruOk ? "ready" : "needs-account",
        original: gelbooruOk ? "ready" : "needs-account",
        sync: !galleryDlAvailable ? "needs-tool" : gelbooruOk ? "ready" : "needs-account",
      },
      lastVerifiedAt: store.gelbooru?.lastVerifiedAt ?? null,
      lastError: store.gelbooru?.lastError ?? null,
      syncNote: "在线图库、画师标签核对与后台同步共用同一组用户 ID 和 API Key。",
    },
    {
      site: "x",
      label: SITE_ACCOUNT_LABELS.x,
      configured: xOk,
      maskedIdentity: xOk ? `auth ${maskToken(store.x!.authToken)}` : null,
      hasWebSession: false,
      hasSyncCredential: xOk,
      capabilities: {
        browse: "limited",
        favorites: "limited",
        original: xOk ? "ready" : "needs-account",
        sync: !galleryDlAvailable ? "needs-tool" : xOk ? "ready" : "needs-account",
      },
      lastVerifiedAt: store.x?.lastVerifiedAt ?? null,
      lastError: store.x?.lastError ?? null,
      syncNote: "仅用于画师订阅同步，保存的 Cookie 仅通过临时配置文件传给 gallery-dl。",
    },
  ];
  for (const site of ["misskey", "mastodon", "bluesky", "bilibili", "behance", "artstation", "instagram", "pinterest", "tumblr"] as const) {
    const record = store.generic?.[site as Exclude<SiteAccountKey, "pixiv" | "danbooru" | "gelbooru" | "x">];
    summaries.push({ site, label: SITE_ACCOUNT_LABELS[site], configured: Boolean(record?.credential), maskedIdentity: record?.credential ? maskToken(record.credential) : null, capabilities: { browse: "ready", favorites: record?.credential ? "ready" : "needs-account", original: "ready", sync: galleryDlAvailable && record?.credential ? "ready" : "limited" }, lastVerifiedAt: record?.lastVerifiedAt ?? null, lastError: record?.lastError ?? null, syncNote: "通过 gallery-dl 站点适配器访问，凭据保存在本机加密存储中。" });
  }
  return summaries;
}
