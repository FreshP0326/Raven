import { lookup } from "node:dns/promises";
import { Agent as HttpAgent, get as httpGet, type IncomingMessage } from "node:http";
import { Agent as HttpsAgent, get as httpsGet } from "node:https";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { loadSharp } from "./lib/lazy-sharp.js";

const keepAliveHttpAgent = new HttpAgent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 16, keepAliveMsecs: 15_000 });
const keepAliveHttpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 16, keepAliveMsecs: 15_000 });

export function webUrl(value: unknown): URL {
  if (typeof value !== "string" || value.length > 2048 || /[\r\n\0]/.test(value)) throw new Error("网址无效");
  const url = new URL(value);
  if (url.href.length > 2048 || !["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("仅支持无凭据的网页地址");
  return url;
}

export function readSourceUrl(request: FastifyRequest): string | undefined {
  const header = request.headers["x-import-source-url"];
  return typeof header === "string" ? webUrl(decodeURIComponent(header)).href : undefined;
}

// Pin the connection to a validated address, including after every redirect.
export async function remoteResponse(
  url: URL,
  signal: AbortSignal,
  redirects = 0,
): Promise<{ response: IncomingMessage; url: URL }> {
  signal.throwIfAborted();
  if (url.port || redirects > 4) throw new Error("端口或重定向无效");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await lookup(host, { all: true });
  const { default: ipaddr } = await import("ipaddr.js");
  const address = addresses.find(({ address }) => {
    const ip = ipaddr.parse(address);
    return ip.range() === "unicast" && (ip.kind() === "ipv4" || ip.match(ipaddr.parse("2000::"), 3));
  });
  if (!address) throw new Error("只允许访问公网地址");
  signal.throwIfAborted();
  const get = url.protocol === "https:" ? httpsGet : httpGet;
  const agent = url.protocol === "https:" ? keepAliveHttpsAgent : keepAliveHttpAgent;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = get(
      url,
      {
        agent,
        signal,
        family: address.family,
        lookup: (_host, _options, done) => done(null, address.address, address.family),
        headers: {
          ...(host === "i.pximg.net" ? { Referer: "https://www.pixiv.net/" } : {}),
          Accept: "*/*",
          "Accept-Encoding": "identity",
          "User-Agent": "Raven/1.0",
        },
      },
      resolve,
    ).on("error", reject);
    request.setTimeout?.(30_000, () => request.destroy(new Error("连接超时")));
  });
  const status = response.statusCode ?? 0;
  if (status === 200) return { response, url };
  response.destroy();
  if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
    return remoteResponse(webUrl(new URL(response.headers.location, url).href), signal, redirects + 1);
  }
  throw new Error("下载失败 · HTTP " + status);
}

export async function download(url: URL, signal: AbortSignal, limit = 25 * 1024 * 1024): Promise<Buffer> {
  const { response } = await remoteResponse(url, signal);
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > limit) throw new Error("下载内容超过大小限制");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } finally {
    response.destroy();
  }
}

export function registerCollectRoutes(
  app: FastifyInstance,
  requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<boolean>,
) {
  app.post<{ Body: { url?: unknown } }>("/api/admin/collect/image", async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    try {
      const bytes = await download(webUrl(request.body?.url), AbortSignal.timeout(20_000));
      const sharp = await loadSharp();
      const { format } = await sharp(bytes).metadata();
      if (!format || !["jpeg", "png", "gif", "webp", "tiff"].includes(format)) throw new Error("不支持的图片格式");
      return reply
        .header("Cache-Control", "no-store")
        .type("image/" + format)
        .send(bytes);
    } catch (error) {
      const message =
        error instanceof Error && /^[\u4e00-\u9fff]/.test(error.message) ? error.message : "无法下载图片，请检查直链";
      return reply.code(422).send({ error: message });
    }
  });
}
