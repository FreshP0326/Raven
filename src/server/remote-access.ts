import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { parseEnvKeys, updateEnvKeys } from "./env-config.js";
import {
  DEFAULT_SERVER_PORT,
  MAX_SERVER_PORT,
  MIN_SERVER_PORT,
  parseValidPort,
  probePortAvailable,
} from "./port-config.js";

export type RemoteAccessMode = "local" | "lan" | "public";
export type PublicAccessSubMode = "tunnel" | "tailscale";

export interface NetworkEndpoint {
  interfaceName: string;
  address: string;
  url: string;
  kind: "lan" | "tailscale" | "virtual";
}

export interface RemoteAccessConfigSnapshot {
  mode: RemoteAccessMode;
  publicSubMode: PublicAccessSubMode;
  host: string;
  port: number;
  allowLanHttp: boolean;
  secureCookies: boolean;
  publicUrl: string;
}

export interface RemoteAccessRoutesOptions {
  envPath?: string;
  dataDir?: string;
  activeHost: string;
  activePort: number;
  activeAllowLanHttp: boolean;
  activeSecureCookies: boolean;
  activePublicUrl: string;
  requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<boolean>;
  getSecurityState(): Promise<{ adminPasswordLength: number; isDefaultAdminPassword: boolean; guestEnabled: boolean; guestScoped: boolean }>;
  onBeforeRestart?: () => Promise<void>;
  onScheduleRestart?: () => void;
}

function isTailscaleAddress(interfaceName: string, address: string): boolean {
  if (/tailscale/i.test(interfaceName)) return true;
  const parts = address.split(".").map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

function isVirtualAdapter(interfaceName: string): boolean {
  return /(vethernet|wsl|docker|vmware|virtualbox|vbox|hyper-v|loopback|teredo|isatap)/i.test(interfaceName);
}

export function discoverLanEndpoints(
  port: number,
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): NetworkEndpoint[] {
  const endpoints: NetworkEndpoint[] = [];
  for (const [interfaceName, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      if (entry.address.startsWith("169.254.")) continue;
      const kind: NetworkEndpoint["kind"] = isTailscaleAddress(interfaceName, entry.address)
        ? "tailscale"
        : isVirtualAdapter(interfaceName)
          ? "virtual"
          : "lan";
      endpoints.push({
        interfaceName,
        address: entry.address,
        url: `http://${entry.address}:${port}`,
        kind,
      });
    }
  }
  const rank = { lan: 0, tailscale: 1, virtual: 2 };
  return endpoints.sort((a, b) => rank[a.kind] - rank[b.kind] || a.interfaceName.localeCompare(b.interfaceName));
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (!value) return fallback;
  const lower = value.trim().toLowerCase();
  if (lower === "true" || lower === "1") return true;
  if (lower === "false" || lower === "0") return false;
  return fallback;
}

function inferMode(host: string, allowLanHttp: boolean, publicUrl: string, subMode?: string): { mode: RemoteAccessMode; publicSubMode: PublicAccessSubMode } {
  if (subMode === "tailscale" && allowLanHttp) return { mode: "public", publicSubMode: "tailscale" };
  if (publicUrl) return { mode: "public", publicSubMode: "tunnel" };
  if (host === "0.0.0.0" || host === "::" || allowLanHttp) return { mode: "lan", publicSubMode: "tunnel" };
  return { mode: "local", publicSubMode: "tunnel" };
}

export function validateHttpsPublicUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/$/, "");
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("公网地址格式无效，请填写完整的 https:// 域名");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("公网访问地址必须使用 https:// 协议（可通过 Cloudflare Tunnel 或 Tailscale Serve 提供）");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== "/")) {
    throw new Error("公网地址不应包含账号、路径、查询参数或锚点");
  }
  return parsed.origin;
}

export function buildFirewallCommand(port: number): string {
  return `New-NetFirewallRule -DisplayName "Raven LAN (${port})" -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${port} -Profile Private`;
}

export function registerRemoteAccessRoutes(app: FastifyInstance, opts: RemoteAccessRoutesOptions): void {
  const envPath = opts.envPath ?? process.env.RAVEN_CONFIG_PATH ?? resolve(".env");

  const activeSubMode = parseEnvKeys(envPath).PUBLIC_SUB_MODE;
  const readConfigured = (): RemoteAccessConfigSnapshot => {
    const env = parseEnvKeys(envPath);
    const host = env.HOST?.trim() || opts.activeHost || "127.0.0.1";
    const port = parseValidPort(env.PORT) ?? opts.activePort ?? DEFAULT_SERVER_PORT;
    const allowLanHttp = parseBool(env.ALLOW_LAN_HTTP, opts.activeAllowLanHttp);
    const secureCookies = parseBool(env.SECURE_COOKIES, opts.activeSecureCookies);
    const publicUrl = env.PUBLIC_URL?.trim().replace(/\/$/, "") ?? opts.activePublicUrl ?? "";
    const inferred = inferMode(host, allowLanHttp, publicUrl, env.PUBLIC_SUB_MODE);
    return {
      mode: inferred.mode,
      publicSubMode: inferred.publicSubMode,
      host,
      port,
      allowLanHttp,
      secureCookies,
      publicUrl,
    };
  };

  const buildPayload = async () => {
    const configured = readConfigured();
    const activeInferred = inferMode(opts.activeHost, opts.activeAllowLanHttp, opts.activePublicUrl, activeSubMode);
    const active: RemoteAccessConfigSnapshot = {
      mode: activeInferred.mode,
      publicSubMode: activeInferred.publicSubMode,
      host: opts.activeHost,
      port: opts.activePort,
      allowLanHttp: opts.activeAllowLanHttp,
      secureCookies: opts.activeSecureCookies,
      publicUrl: opts.activePublicUrl,
    };
    const restartRequired =
      configured.host !== active.host ||
      configured.port !== active.port ||
      configured.allowLanHttp !== active.allowLanHttp ||
      configured.secureCookies !== active.secureCookies ||
      configured.publicUrl !== active.publicUrl;

    const sec = await opts.getSecurityState();
    const warnings: string[] = [];
    if (sec.isDefaultAdminPassword) warnings.push("管理员仍在使用默认口令，开启局域网或公网访问前请先修改。");
    if ((configured.mode === "public" || Boolean(configured.publicUrl)) && sec.adminPasswordLength < 12) {
      warnings.push("公网访问建议将管理员口令设为至少 12 位。");
    }
    if (configured.publicUrl && !configured.secureCookies) {
      warnings.push("已填写公网 HTTPS 地址，但 SECURE_COOKIES 未启用，请开启安全 Cookie。");
    }
    if (sec.guestEnabled && !sec.guestScoped) {
      warnings.push("访客登录已启用但尚未指定授权文件夹，当前访客会被安全拦截。");
    }

    return {
      active,
      configured,
      restartRequired,
      canAutoRestart: Boolean(opts.onScheduleRestart),
      minPort: MIN_SERVER_PORT,
      maxPort: MAX_SERVER_PORT,
      localUrl: `http://127.0.0.1:${configured.port}`,
      endpoints: discoverLanEndpoints(opts.activePort),
      firewallCommand: buildFirewallCommand(configured.port),
      securityChecklist: {
        strongAdminPassword: !sec.isDefaultAdminPassword && sec.adminPasswordLength >= 12,
        httpsEnforced: !configured.publicUrl || (configured.publicUrl.startsWith("https://") && configured.secureCookies),
        guestScoped: !sec.guestEnabled || sec.guestScoped,
        warnings,
      },
    };
  };

  app.get("/api/admin/remote-access", async (request, reply) => {
    if (!(await opts.requireAdmin(request, reply))) return;
    return buildPayload();
  });

  let restartScheduled = false;
  app.put<{
    Body: {
      mode?: unknown;
      publicSubMode?: unknown;
      port?: unknown;
      publicUrl?: unknown;
      allowLanHttp?: unknown;
      restartNow?: unknown;
    };
  }>("/api/admin/remote-access", { config: { rateLimit: { max: 8, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!(await opts.requireAdmin(request, reply))) return;
    if (restartScheduled) {
      return reply.code(409).send({ error: "服务重启已经安排，请稍候" });
    }
    const body = request.body ?? {};
    const mode = body.mode;
    if (mode !== "local" && mode !== "lan" && mode !== "public") {
      return reply.code(400).send({ error: "无效的访问模式" });
    }
    const port = parseValidPort(body.port ?? opts.activePort);
    if (port === null) {
      return reply.code(400).send({ error: `端口必须是 ${MIN_SERVER_PORT} 到 ${MAX_SERVER_PORT} 之间的整数` });
    }
    if (port !== opts.activePort) {
      const available =
        (await probePortAvailable(port, "127.0.0.1")) &&
        (await probePortAvailable(port, "0.0.0.0"));
      if (!available) {
        return reply.code(409).send({ error: `端口 ${port} 已被本机其他程序占用，请换一个端口` });
      }
    }

    let nextHost = "127.0.0.1";
    let nextAllowLanHttp = false;
    let nextSecureCookies = false;
    let nextPublicUrl = "";

    try {
      if (mode === "local") {
        nextHost = "127.0.0.1";
        nextAllowLanHttp = false;
        nextSecureCookies = false;
        nextPublicUrl = "";
      } else if (mode === "lan") {
        nextHost = "0.0.0.0";
        nextAllowLanHttp = true;
        nextSecureCookies = false;
        nextPublicUrl = "";
      } else {
        const subMode: PublicAccessSubMode = body.publicSubMode === "tailscale" ? "tailscale" : "tunnel";
        nextPublicUrl = validateHttpsPublicUrl(typeof body.publicUrl === "string" ? body.publicUrl : "");
        if (subMode === "tunnel" && !nextPublicUrl) {
          return reply.code(400).send({ error: "公网反向代理模式需要填写 https:// 公网访问地址" });
        }
        if (subMode === "tailscale") {
          nextHost = "0.0.0.0";
          nextAllowLanHttp = true;
          nextSecureCookies = Boolean(nextPublicUrl);
        } else {
          nextAllowLanHttp = body.allowLanHttp === true;
          nextHost = nextAllowLanHttp ? "0.0.0.0" : "127.0.0.1";
          nextSecureCookies = true;
        }
      }
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "远程访问配置无效" });
    }

    await updateEnvKeys(
      {
        HOST: nextHost,
        PORT: String(port),
        ALLOW_LAN_HTTP: nextAllowLanHttp ? "true" : "false",
        SECURE_COOKIES: nextSecureCookies ? "true" : "false",
        PUBLIC_URL: nextPublicUrl,
        PUBLIC_SUB_MODE: mode === "public" && body.publicSubMode === "tailscale" ? "tailscale" : "tunnel",
      },
      envPath,
    );

    const payload = await buildPayload();
    const restartNow = body.restartNow === true;
    if (restartNow && payload.restartRequired && opts.onScheduleRestart) {
      if (opts.onBeforeRestart) {
        try {
          await opts.onBeforeRestart();
        } catch (error) {
          return reply.code(503).send({
            error: `配置已保存，但重启前安全弹出图库失败：${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
      const intentPayload = JSON.stringify({ kind: "remote-access-change", port, host: nextHost, at: Date.now() }, null, 2);
      const intentTargets = new Set<string>([
        join(resolve(dirname(envPath), "data"), "restart-intent.json"),
        ...(opts.dataDir ? [join(resolve(opts.dataDir), "restart-intent.json")] : [join(resolve(process.env.DATA_DIR ?? "data"), "restart-intent.json")]),
      ]);
      for (const target of intentTargets) {
        try {
          mkdirSync(dirname(target), { recursive: true });
          await writeFile(target, intentPayload, "utf8");
        } catch {
          // Non-fatal
        }
      }
      restartScheduled = true;
      await reply.code(202).send({
        ok: true,
        scheduled: true,
        message: "远程访问配置已保存，服务正在重启生效…",
        ...payload,
      });
      opts.onScheduleRestart();
      return;
    }

    return {
      ok: true,
      scheduled: false,
      message: payload.restartRequired ? "配置已写入配置文件，重启服务后生效。" : "远程访问配置已保存。",
      ...payload,
    };
  });

  app.post<{ Body: { publicUrl?: unknown } }>("/api/admin/remote-access/check", async (request, reply) => {
    if (!(await opts.requireAdmin(request, reply))) return;
    const checks: Array<{ id: string; label: string; status: "pass" | "warn" | "fail"; detail: string }> = [];

    // 1. Local server loopback check
    try {
      const response = await fetch(`http://127.0.0.1:${opts.activePort}/api/health`, {
        signal: AbortSignal.timeout(4000),
      });
      checks.push({
        id: "local",
        label: "本机服务监听",
        status: response.ok ? "pass" : "fail",
        detail: response.ok ? `http://127.0.0.1:${opts.activePort} 正常响应` : `返回 HTTP ${response.status}`,
      });
    } catch {
      checks.push({
        id: "local",
        label: "本机服务监听",
        status: "fail",
        detail: "本机回环健康检查未响应",
      });
    }

    // 2. LAN bind check
    const lanBound = opts.activeHost === "0.0.0.0" || opts.activeHost === "::";
    checks.push({
      id: "lan",
      label: "局域网监听状态",
      status: lanBound ? "pass" : "warn",
      detail: lanBound ? `已监听 ${opts.activeHost}:${opts.activePort}` : `当前仅监听本机 (${opts.activeHost})`,
    });

    // 3. Optional public HTTPS probe
    const configured = readConfigured();
    const candidateRaw = typeof request.body?.publicUrl === "string" && request.body.publicUrl.trim()
      ? request.body.publicUrl.trim()
      : (configured.publicUrl || opts.activePublicUrl);
    if (candidateRaw) {
      let target: string;
      try {
        target = validateHttpsPublicUrl(candidateRaw);
        const response = await fetch(`${target}/api/health`, {
          redirect: "error",
          signal: AbortSignal.timeout(8000),
        });
        const body = response.ok ? (await response.json().catch(() => null)) as Record<string, unknown> | null : null;
        const validHealth = Boolean(body && body.ok === true && typeof body.eagleConnected === "boolean");
        checks.push({
          id: "public",
          label: "公网 HTTPS 连通性",
          status: validHealth ? "pass" : "fail",
          detail: validHealth
            ? `${target} TLS 与健康检查均通过`
            : response.ok
              ? "公网地址已响应，但返回内容不是 Raven 健康接口"
              : `公网检查返回 HTTP ${response.status}`,
        });
      } catch (error) {
        checks.push({
          id: "public",
          label: "公网 HTTPS 连通性",
          status: "fail",
          detail: error instanceof Error && /https:/.test(error.message)
            ? error.message
            : "无法连接公网地址，请确认隧道或反向代理已启动且证书有效",
        });
      }
    }

    return {
      ok: checks.every((c) => c.status !== "fail"),
      checks,
      checkedAt: new Date().toISOString(),
    };
  });
}
