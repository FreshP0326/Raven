import type { Provider } from "./subscription.js";

export type { Provider } from "./subscription.js";

export type Post = {
  provider: Provider;
  id: string;
  custom?: { url: string; position: number; after?: string; postUrl?: string };
  page?: number;
  pages?: number;
  md5: string;
  rating: string;
  tags: string[];
  mediaUrl?: string;
  fallbackMediaUrl?: string;
  mediaKind?: "image" | "video";
  postUrl?: string;
  referer?: string;
  createdAt?: string;
};

export type Source = {
  probeOnly?: boolean;
  provider: Provider;
  tag: string;
  after?: string;
  afterId?: string;
  lastPostCount?: number;
  postCountVerifiedAt?: number;
};

export function postKey(post: Pick<Post, "provider" | "id" | "page">): string {
  return post.provider + ":" + post.id + (post.page === undefined ? "" : ":p" + post.page);
}

function isNonUnicastIpv4(a: number, b: number, c: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 carrierGradeNat
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 linkLocal
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 reserved
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 documentation
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4Relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 documentation
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 documentation
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  const parts = host.split(".").map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [parts[0], parts[1], parts[2], parts[3]];
}

function parseIpv6Groups(raw: string): number[] | null {
  const withoutZone = raw.split("%")[0];
  if (!withoutZone) return null;
  let working = withoutZone;
  let ipv4Tail: [number, number] | null = null;
  const lastColon = working.lastIndexOf(":");
  if (lastColon >= 0 && working.includes(".")) {
    const octets = parseIpv4Octets(working.slice(lastColon + 1));
    if (!octets) return null;
    ipv4Tail = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    working = working.slice(0, lastColon + 1) + "0:0";
  }
  const halves = working.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(Number.parseInt(token, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]);
  if (!left) return null;
  let groups: number[];
  if (halves.length === 2) {
    const right = parsePart(halves[1]);
    if (!right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }
  if (ipv4Tail) {
    groups[6] = ipv4Tail[0];
    groups[7] = ipv4Tail[1];
  }
  return groups;
}

export function isPrivateOrLocalHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan")
  ) {
    return true;
  }
  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    return isNonUnicastIpv4(ipv4[0], ipv4[1], ipv4[2]);
  }
  if (host.includes(":")) {
    const groups = parseIpv6Groups(host);
    // Fail-closed on malformed IPv6 literals.
    if (!groups) return true;
    // IPv4-mapped IPv6 (::ffff:a.b.c.d)
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff
    ) {
      return isNonUnicastIpv4((groups[6] >>> 8) & 0xff, groups[6] & 0xff, (groups[7] >>> 8) & 0xff);
    }
    // Reject anything outside global unicast 2000::/3 (covers ::, ::1, fc00::/7, fe80::/10, ff00::/8, etc.).
    if ((groups[0] & 0xe000) !== 0x2000) return true;
    // Non-unicast/special allocations inside 2000::/3.
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true; // documentation 2001:db8::/32
    if (groups[0] === 0x2001 && groups[1] === 0x0000) return true; // teredo 2001::/32
    if (groups[0] === 0x2002) return true; // 6to4 2002::/16
    if (groups[0] === 0x2001 && groups[1] === 0x0002 && groups[2] === 0x0000) return true; // benchmark 2001:2::/48
    if (groups[0] === 0x2001 && ((groups[1] & 0xfff0) === 0x0010 || (groups[1] & 0xfff0) === 0x0020)) return true; // orchid/orchid2
    return false;
  }
  return false;
}

export function resolvePostUrl(
  post: Post,
  deps: {
    validateGalleryUrl: (url: string) => string;
    createInputError: (message: string) => Error;
  },
): string {
  const { provider, id, custom } = post;
  if (post.postUrl) {
    let parsed: URL;
    try {
      parsed = new URL(post.postUrl);
    } catch {
      throw deps.createInputError("无效的作品地址");
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      isPrivateOrLocalHost(parsed.hostname)
    ) {
      throw deps.createInputError("无效的作品地址");
    }
    return parsed.href;
  }
  if (provider === "gallery" && custom) return deps.validateGalleryUrl(custom.url);
  if (provider === "x") {
    if (!/^\d+$/.test(id)) throw deps.createInputError("无效的推文编号");
    return "https://x.com/i/web/status/" + id;
  }
  if (provider === "bilibili") {
    if (/^BV[A-Za-z0-9]+$/i.test(id)) return "https://www.bilibili.com/video/" + id;
    if (/^\d+$/.test(id)) return "https://www.bilibili.com/opus/" + id;
    throw deps.createInputError("无效的 Bilibili 作品编号");
  }
  if (!/^\d+$/.test(id)) throw deps.createInputError("无效的作品编号");
  if (provider === "pixiv") return "https://www.pixiv.net/artworks/" + id;
  return provider === "gelbooru"
    ? "https://gelbooru.com/index.php?page=post&s=view&id=" + id
    : "https://danbooru.donmai.us/posts/" + id;
}
